/**
 * A Wings console websocket session: auth, console history, live output,
 * state changes and token refresh. Uses Node's built-in WebSocket, which
 * (unlike the browser one) can send the Origin header Wings checks.
 */
import { stripAnsi } from "../../output.js";
import { PanelError, type PanelClient } from "./panel.js";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: { data?: unknown; message?: string }) => void): void;
}

export type WsFactory = (url: string, origin: string) => WebSocketLike;

export const defaultWsFactory: WsFactory = (url, origin) =>
  new WebSocket(url, { headers: { Origin: origin } } as unknown as string[]) as unknown as WebSocketLike;

const MAX_LINES = 5000;
const OPEN = 1;

export interface SessionOptions {
  origin: string;
  wsFactory?: WsFactory;
  authTimeoutMs?: number;
  /** Open sessions, so hub shutdown can close them. */
  registry?: Set<ConsoleSession>;
}

export class ConsoleSession {
  state: string | undefined;
  closed = false;
  private readonly buf: string[] = [];
  /** Lines dropped from the front of buf (so indexes stay stable). */
  private dropped = 0;
  private readonly listeners = new Set<() => void>();
  private lastLineAt = Date.now();
  private closeReason: string | undefined;

  private constructor(
    private readonly ws: WebSocketLike,
    private readonly client: PanelClient,
    private readonly serverId: string,
    private readonly registry?: Set<ConsoleSession>,
  ) {}

  static async open(client: PanelClient, serverId: string, o: SessionOptions): Promise<ConsoleSession> {
    const creds = await client.websocket(serverId);
    if (!creds.socket || !creds.token) throw new PanelError(502, "the panel didn't return a console connection", { what: "console connection" });
    const ws = (o.wsFactory ?? defaultWsFactory)(creds.socket, o.origin);
    const s = new ConsoleSession(ws, client, serverId, o.registry);
    o.registry?.add(s);
    try {
      await s.authenticate(creds.token, o.authTimeoutMs ?? 10_000);
    } catch (e) {
      s.close();
      throw e;
    }
    return s;
  }

  private authenticate(token: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(
        () => done(new PanelError(0, "the node's console didn't answer in time (is Wings reachable from the MCP hub?)", { what: "console connection" })),
        timeoutMs,
      );
      this.ws.addEventListener("open", () => this.send("auth", [token]));
      this.ws.addEventListener("error", (ev) => {
        done(new PanelError(0, `couldn't open the node's console${ev.message ? `: ${ev.message}` : ""} (is Wings reachable from the MCP hub, and is the panel URL its allowed origin?)`, { what: "console connection" }));
      });
      this.ws.addEventListener("close", () => {
        this.closed = true;
        this.registry?.delete(this);
        done(new PanelError(0, this.closeReason ?? "the node closed the console connection", { what: "console connection" }));
        this.notify();
      });
      this.ws.addEventListener("message", (ev) => {
        let msg: { event?: string; args?: unknown[] };
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg;
        } catch {
          return;
        }
        const arg = typeof msg.args?.[0] === "string" ? (msg.args[0] as string) : "";
        switch (msg.event) {
          case "auth success":
            done();
            break;
          case "jwt error":
            this.closeReason = `the node refused the console token: ${arg}`;
            done(new PanelError(403, arg || "console token refused", { what: "console connection", permission: "websocket.connect" }));
            break;
          case "token expiring":
          case "token expired":
            void this.refresh();
            break;
          case "status":
            this.state = arg || this.state;
            break;
          case "console output":
            this.push(arg);
            break;
          case "install output":
            this.push(`[install] ${arg}`);
            break;
          case "daemon message":
            this.push(`[daemon] ${arg}`);
            break;
          case "daemon error":
            this.push(`[daemon error] ${arg}`);
            break;
          default:
            return;
        }
        this.notify();
      });
    });
  }

  private async refresh(): Promise<void> {
    try {
      const creds = await this.client.websocket(this.serverId);
      this.send("auth", [creds.token]);
    } catch {
      // The session ends when the old token expires; callers see `closed`.
    }
  }

  private send(event: string, args?: string[]): void {
    if (this.ws.readyState === OPEN) this.ws.send(JSON.stringify(args ? { event, args } : { event }));
  }

  private push(raw: string): void {
    this.lastLineAt = Date.now();
    for (const line of stripAnsi(raw).split(/\r?\n/)) {
      this.buf.push(line.replace(/\s+$/, ""));
    }
    while (this.buf.length > MAX_LINES) {
      this.buf.shift();
      this.dropped++;
    }
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }

  /** Index of the next line to arrive. */
  get cursor(): number {
    return this.dropped + this.buf.length;
  }

  linesSince(index: number): string[] {
    return this.buf.slice(Math.max(0, index - this.dropped));
  }

  /** Resolves when `done()` is true, the session closes, or `ms` passes. Calls onTick every tickMs. */
  waitUntil(done: () => boolean, ms: number, onTick?: () => void, tickMs = 5000): Promise<{ met: boolean; timedOut: boolean }> {
    return new Promise((resolve) => {
      let tick: NodeJS.Timeout | undefined;
      const finish = (met: boolean, timedOut: boolean) => {
        this.listeners.delete(check);
        clearTimeout(timer);
        if (tick) clearInterval(tick);
        resolve({ met, timedOut });
      };
      const check = () => {
        if (done()) finish(true, false);
        else if (this.closed) finish(false, false);
      };
      const timer = setTimeout(() => finish(done(), true), ms);
      if (onTick) tick = setInterval(onTick, tickMs);
      this.listeners.add(check);
      check();
    });
  }

  /** Asks Wings for its recent console lines (about the last 150) and returns them. */
  async history(quietMs = 750, maxMs = 5000): Promise<string[]> {
    const from = this.cursor;
    const started = Date.now();
    this.send("send logs");
    for (;;) {
      await new Promise((r) => setTimeout(r, 50));
      const now = Date.now();
      const got = this.cursor > from;
      if (this.closed || now - started >= maxMs) break;
      if (got && now - this.lastLineAt >= quietMs) break;
      if (!got && now - started >= quietMs * 2) break;
    }
    return this.linesSince(from);
  }

  sendCommand(command: string): void {
    this.send("send command", [command]);
  }

  close(): void {
    this.registry?.delete(this);
    if (!this.closed) {
      this.closed = true;
      try {
        this.ws.close(1000, "done");
      } catch {
        // already gone
      }
    }
  }
}
