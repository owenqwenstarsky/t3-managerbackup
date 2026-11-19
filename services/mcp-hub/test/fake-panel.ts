/**
 * A local stand-in for a Pterodactyl panel and its Wings node: the Client API
 * routes the hub uses, signed download/upload URLs, and the console websocket
 * (Origin check, auth, logs, commands, power state changes, token refresh).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export const KEY = "ptlc_testkeyABCDEF123456";
const DIR = "dir" as const;

export interface FakeDb {
  id: string;
  name: string;
  username: string;
  password: string;
  remote: string;
}

export interface FakeServer {
  id: string;
  uuid: string;
  name: string;
  node: string;
  state: string;
  permissions: string[];
  files: Map<string, Uint8Array | typeof DIR>;
  modified: Map<string, number>;
  history: string[];
  databases: FakeDb[];
  vars: { env: string; name: string; value: string; editable: boolean }[];
  sockets: Set<WebSocket>;
  /** State changes with their time, for staleMs. */
  stateLog?: { state: string; at: number }[];
}

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: string;
  headers: IncomingMessage["headers"];
}

const parent = (p: string) => (p.lastIndexOf("/") <= 0 ? "/" : p.slice(0, p.lastIndexOf("/")));
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const norm = (p: string) => `/${p.split("/").filter((s) => s && s !== ".").join("/")}`;

export class FakePanel {
  readonly requests: Recorded[] = [];
  readonly servers = new Map<string, FakeServer>();
  /** "METHOD /path" → statuses to answer with before succeeding. */
  readonly failures = new Map<string, number[]>();
  readonly origins: (string | undefined)[] = [];
  allowedOrigin = "";
  admin = false;
  /** Seconds between power state steps. */
  stepMs = 20;
  /** How far /resources lags behind the node's real state (ms), like a panel serving a cached state. */
  staleMs = 0;
  /** Send "token expiring" right after auth. */
  expireTokens = false;
  wsTokens = 0;
  private http!: Server;
  private wss!: WebSocketServer;
  url = "";

  /** Runs after Wings stores an upload, e.g. to race another writer. */
  afterWingsUpload?: (id: string, name: string) => void;

  addServer(s: Partial<FakeServer> & { id: string; name: string }): FakeServer {
    const srv: FakeServer = {
      uuid: `${s.id}-0000-4000-8000-000000000000`,
      node: "node-1",
      state: "running",
      permissions: ["*"],
      files: new Map([["/", DIR]]),
      modified: new Map(),
      history: ["[12:00:00 INFO]: Starting minecraft server", "[12:00:05 INFO]: Done (5.0s)! For help, type \"help\""],
      databases: [],
      vars: [
        { env: "SERVER_JARFILE", name: "Server Jar File", value: "server.jar", editable: true },
        { env: "BUILD_NUMBER", name: "Build", value: "latest", editable: false },
      ],
      sockets: new Set(),
      ...s,
    };
    this.servers.set(srv.id, srv);
    return srv;
  }

  setFile(id: string, path: string, content: string | Uint8Array, modifiedAt = Date.now() - 60_000): void {
    const s = this.srv(id);
    const p = norm(path);
    for (let d = parent(p); ; d = parent(d)) {
      if (!s.files.has(d)) s.files.set(d, DIR);
      if (d === "/") break;
    }
    s.files.set(p, typeof content === "string" ? new TextEncoder().encode(content) : content);
    s.modified.set(p, modifiedAt);
  }

  file(id: string, path: string): string | undefined {
    const f = this.srv(id).files.get(norm(path));
    return f === undefined || f === DIR ? undefined : new TextDecoder().decode(f);
  }

  srv(id: string): FakeServer {
    const s = this.servers.get(id);
    if (!s) throw new Error(`no fake server ${id}`);
    return s;
  }

  calls(method: string, pathPart: string): Recorded[] {
    return this.requests.filter((r) => r.method === method && r.path.includes(pathPart));
  }

  async start(): Promise<void> {
    this.http = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on("upgrade", (req, socket, head) => {
      this.origins.push(req.headers.origin);
      const m = /^\/wings\/ws\/([0-9a-f]{8})/.exec(req.url ?? "");
      if (!m || (this.allowedOrigin && req.headers.origin !== this.allowedOrigin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws, m[1] as string));
    });
    await new Promise<void>((r) => this.http.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
    if (!this.allowedOrigin) this.allowedOrigin = this.url;
  }

  async stop(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    this.http.closeAllConnections();
    await new Promise((r) => this.http.close(r));
  }

  // ------------------------------------------------------------ console --

  private emit(s: FakeServer, event: string, ...args: string[]): void {
    for (const ws of s.sockets) ws.send(JSON.stringify({ event, args }));
  }

  private line(s: FakeServer, text: string): void {
    s.history.push(text);
    this.emit(s, "console output", text);
  }

  private setState(s: FakeServer, state: string): void {
    (s.stateLog ??= [{ state: s.state, at: 0 }]).push({ state, at: Date.now() });
    s.state = state;
    this.emit(s, "status", state);
  }

  /** The state /resources reports: the real one, or what it was staleMs ago. */
  reportedState(s: FakeServer): string {
    if (!this.staleMs || !s.stateLog) return s.state;
    const cutoff = Date.now() - this.staleMs;
    return [...s.stateLog].reverse().find((e) => e.at <= cutoff)?.state ?? s.state;
  }

  private steps(s: FakeServer, steps: (() => void)[]): void {
    steps.forEach((fn, i) => setTimeout(fn, this.stepMs * (i + 1)));
  }

  power(s: FakeServer, signal: string): void {
    const up = [() => this.setState(s, "starting"), () => this.line(s, "[INFO]: Loading plugins"), () => this.line(s, '[INFO]: Done (1.2s)! For help, type "help"'), () => this.setState(s, "running")];
    const down = [() => this.setState(s, "stopping"), () => this.line(s, "[INFO]: Stopping server"), () => this.setState(s, "offline")];
    // Like Wings, a start on a server that isn't offline does nothing.
    if (signal === "start" && s.state === "offline") this.steps(s, up);
    if (signal === "stop") this.steps(s, down);
    if (signal === "restart") this.steps(s, [...down, ...up]);
    if (signal === "kill") this.steps(s, [() => this.setState(s, "offline")]);
  }

  private onSocket(ws: WebSocket, id: string): void {
    const s = this.servers.get(id);
    if (!s) return ws.close();
    let authed = false;
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { event: string; args?: string[] };
      if (msg.event === "auth") {
        if (!msg.args?.[0]?.startsWith("wstoken-")) {
          ws.send(JSON.stringify({ event: "jwt error", args: ["invalid token"] }));
          return;
        }
        const first = !authed;
        authed = true;
        s.sockets.add(ws);
        ws.send(JSON.stringify({ event: "auth success" }));
        if (first) ws.send(JSON.stringify({ event: "status", args: [s.state] }));
        if (first && this.expireTokens) ws.send(JSON.stringify({ event: "token expiring" }));
        return;
      }
      if (!authed) return;
      if (msg.event === "send logs" && s.state !== "offline") {
        for (const l of s.history.slice(-150)) ws.send(JSON.stringify({ event: "console output", args: [l] }));
      }
      if (msg.event === "send command") this.command(s, msg.args?.[0] ?? "");
    });
    ws.on("close", () => s.sockets.delete(ws));
  }

  private command(s: FakeServer, cmd: string): void {
    setTimeout(() => {
      this.line(s, `> ${cmd}`);
      if (cmd === "list") this.line(s, "\u001b[33mThere are 0 of a max of 20 players online\u001b[0m");
      else this.line(s, `Unknown command: ${cmd}`);
    }, 10);
  }

  // --------------------------------------------------------------- http --

  private send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    if (body === undefined) {
      res.writeHead(status, headers);
      return void res.end();
    }
    if (body instanceof Uint8Array) {
      res.writeHead(status, { "Content-Type": "application/octet-stream", "Content-Length": String(body.length), ...headers });
      return void res.end(body);
    }
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/plain" : "application/json", ...headers });
    res.end(text);
  }

  private err(res: ServerResponse, status: number, detail: string): void {
    this.send(res, status, { errors: [{ code: "Error", status: String(status), detail }] });
  }

  private fileObj(s: FakeServer, p: string) {
    const f = s.files.get(p);
    const isFile = f !== DIR;
    return {
      object: "file_object",
      attributes: {
        name: base(p),
        mode: isFile ? "-rw-r--r--" : "drwxr-xr-x",
        size: isFile && f ? f.length : 4096,
        is_file: isFile,
        is_symlink: false,
        mimetype: isFile ? "text/plain" : "inode/directory",
        created_at: new Date(0).toISOString(),
        modified_at: new Date(s.modified.get(p) ?? Date.now() - 3_600_000).toISOString(),
      },
    };
  }

  private serverObj(s: FakeServer) {
    return {
      object: "server",
      attributes: {
        server_owner: s.permissions.includes("*"),
        identifier: s.id,
        uuid: s.uuid,
        name: s.name,
        node: s.node,
        description: "",
        status: null,
        is_suspended: false,
        is_installing: false,
        is_transferring: false,
        limits: { memory: 4096, swap: 0, disk: 10240, io: 500, cpu: 200 },
        invocation: "java -Xms128M -Xmx4096M -jar server.jar",
        docker_image: "ghcr.io/pterodactyl/yolks:java_21",
        feature_limits: { databases: 2, allocations: 1, backups: 0 },
        relationships: { allocations: { object: "list", data: [{ object: "allocation", attributes: { id: 1, ip: "10.0.0.5", ip_alias: "play.example", port: 25565, is_default: true } }] } },
      },
    };
  }

  private dbObj(d: FakeDb, withPassword: boolean) {
    return {
      object: "server_database",
      attributes: {
        id: d.id,
        host: { address: "db.example", port: 3306 },
        name: d.name,
        username: d.username,
        connections_from: d.remote,
        max_connections: 0,
        ...(withPassword ? { relationships: { password: { object: "database_password", attributes: { password: d.password } } } } : {}),
      },
    };
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req as AsyncIterable<Buffer>) chunks.push(c);
    return Buffer.concat(chunks);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const raw = await this.body(req);
    const query = Object.fromEntries(url.searchParams);
    const isUpload = url.pathname === "/wings/upload";
    this.requests.push({ method: req.method ?? "GET", path: url.pathname, query, body: isUpload ? undefined : raw.toString("utf8"), headers: req.headers });
    const key = `${req.method} ${url.pathname}`;
    const fails = this.failures.get(key);
    if (fails?.length) {
      const status = fails.shift() as number;
      return this.err(res, status, `injected ${status}`);
    }
    if (url.pathname.startsWith("/wings/")) return this.wings(url, raw, req, res);
    if (!url.pathname.startsWith("/api/client")) return this.err(res, 404, "not found");
    if (req.headers.authorization !== `Bearer ${KEY}`) return this.err(res, 401, "Unauthenticated.");
    const json = () => (raw.length ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {});
    const p = url.pathname.slice("/api/client".length);

    if (p === "/account") return this.send(res, 200, { object: "user", attributes: { id: 1, admin: this.admin, username: "t3-agent", email: "a@example" } });
    if (p === "" || p === "/") {
      const all = [...this.servers.values()];
      return this.send(res, 200, { object: "list", data: all.map((s) => this.serverObj(s)), meta: { pagination: { total: all.length, count: all.length, per_page: 50, current_page: 1, total_pages: 1 } } });
    }
    const m = /^\/servers\/([^/]+)(\/.*)?$/.exec(p);
    const s = m ? this.servers.get(m[1] as string) : undefined;
    if (!m || !s) return this.err(res, 404, "The requested resource could not be found on the server.");
    const sub = m[2] ?? "";
    const id = s.id;

    switch (`${req.method} ${sub}`) {
      case "GET ":
        return this.send(res, 200, { ...this.serverObj(s), meta: { is_server_owner: s.permissions.includes("*"), user_permissions: s.permissions } });
      case "GET /resources": {
        const state = this.reportedState(s);
        return this.send(res, 200, {
          object: "stats",
          attributes: {
            current_state: state,
            is_suspended: false,
            resources: { memory_bytes: 1024 ** 3, cpu_absolute: 42.5, disk_bytes: 2 * 1024 ** 3, network_rx_bytes: 1000, network_tx_bytes: 2000, uptime: state === "running" ? 3_600_000 : 0 },
          },
        });
      }
      case "POST /power": {
        const signal = String(json().signal);
        this.power(s, signal);
        return this.send(res, 204);
      }
      case "POST /command":
        if (s.state !== "running") return this.err(res, 502, "Server must be online in order to send commands.");
        this.command(s, String(json().command));
        return this.send(res, 204);
      case "GET /websocket":
        this.wsTokens++;
        return this.send(res, 200, { data: { token: `wstoken-${this.wsTokens}`, socket: `${this.url.replace("http", "ws")}/wings/ws/${id}` } });
      case "GET /files/list": {
        const dir = norm(query.directory ?? "/");
        if (s.files.get(dir) !== DIR) return this.err(res, 404, "The requested resource was not found on this server.");
        const items = [...s.files.keys()].filter((k) => k !== "/" && parent(k) === dir).map((k) => this.fileObj(s, k));
        return this.send(res, 200, { object: "list", data: items });
      }
      case "GET /files/contents": {
        const f = s.files.get(norm(query.file ?? ""));
        if (f === undefined) return this.err(res, 404, "The requested resource was not found on this server.");
        if (f === DIR) return this.err(res, 400, "Cannot perform that action: file is a directory.");
        if (f.length > 4 * 1024 * 1024) return this.err(res, 400, "The file is too large to edit.");
        return this.send(res, 200, f);
      }
      case "GET /files/download":
        return this.send(res, 200, { object: "signed_url", attributes: { url: `${this.url}/wings/download?token=dl&id=${id}&file=${encodeURIComponent(query.file ?? "")}` } });
      case "POST /files/write":
        this.setFile(id, query.file ?? "", new Uint8Array(raw), Date.now());
        return this.send(res, 204);
      case "PUT /files/rename": {
        const b = json() as { root: string; files: { from: string; to: string }[] };
        for (const f of b.files) {
          const from = norm(`${b.root}/${f.from}`);
          const to = norm(`${b.root}/${f.to}`);
          // Like Wings, refuse to rename onto an existing file or folder.
          if (s.files.has(to)) return this.send(res, 500, { errors: [{ code: "InternalServerError", detail: "file exists" }] });
          for (const k of [...s.files.keys()]) {
            if (k === from || k.startsWith(`${from}/`)) {
              const v = s.files.get(k) as Uint8Array | typeof DIR;
              s.files.delete(k);
              s.files.set(to + k.slice(from.length), v);
            }
          }
        }
        return this.send(res, 204);
      }
      case "POST /files/copy": {
        const loc = norm(String(json().location));
        const f = s.files.get(loc);
        if (!f || f === DIR) return this.err(res, 404, "not found");
        const n = base(loc);
        const dot = n.lastIndexOf(".");
        const copy = dot > 0 ? `${n.slice(0, dot)} copy${n.slice(dot)}` : `${n} copy`;
        this.setFile(id, `${parent(loc)}/${copy}`, f);
        return this.send(res, 204);
      }
      case "POST /files/create-folder": {
        const b = json() as { root: string; name: string };
        s.files.set(norm(`${b.root}/${b.name}`), DIR);
        return this.send(res, 204);
      }
      case "POST /files/compress": {
        const b = json() as { root: string; files: string[] };
        const name = `archive-${b.files.length}.tar.gz`;
        this.setFile(id, `${b.root}/${name}`, new Uint8Array([0x1f, 0x8b, 1, 2, 3]));
        return this.send(res, 200, this.fileObj(s, norm(`${b.root}/${name}`)));
      }
      case "POST /files/decompress": {
        const b = json() as { root: string; file: string };
        this.setFile(id, `${b.root}/extracted.txt`, "extracted");
        return this.send(res, 204);
      }
      case "POST /files/delete": {
        const b = json() as { root: string; files: string[] };
        for (const f of b.files) {
          const target = norm(`${b.root}/${f}`);
          for (const k of [...s.files.keys()]) if (k === target || k.startsWith(`${target}/`)) s.files.delete(k);
        }
        return this.send(res, 204);
      }
      case "GET /files/upload":
        return this.send(res, 200, { object: "signed_url", attributes: { url: `${this.url}/wings/upload?token=up&id=${id}` } });
      case "POST /files/pull": {
        const b = json() as { url: string; directory: string; filename?: string };
        if (b.url.includes("blocked")) return this.err(res, 400, "This node does not allow remote downloads.");
        this.setFile(id, `${b.directory}/${b.filename ?? base(new URL(b.url).pathname)}`, "pulled");
        return this.send(res, 204);
      }
      case "GET /databases":
        return this.send(res, 200, { object: "list", data: s.databases.map((d) => this.dbObj(d, query.include === "password")) });
      case "POST /databases": {
        const b = json() as { database: string; remote: string };
        if (s.databases.length >= 2) return this.err(res, 400, "Cannot create additional databases on this server.");
        const d: FakeDb = { id: `db${s.databases.length + 1}`, name: `s1_${b.database}`, username: `u1_${b.database}`, password: "p@ss:w/rd#1", remote: b.remote };
        s.databases.push(d);
        return this.send(res, 200, this.dbObj(d, true));
      }
      case "GET /startup":
        return this.send(res, 200, {
          object: "list",
          data: s.vars.map((v) => ({ object: "egg_variable", attributes: { name: v.name, description: "", env_variable: v.env, default_value: "server.jar", server_value: v.value, is_editable: v.editable, rules: "required|string" } })),
          meta: { startup_command: "java -jar server.jar", raw_startup_command: "java -jar {{SERVER_JARFILE}}", docker_images: { "Java 21": "ghcr.io/pterodactyl/yolks:java_21" } },
        });
      case "PUT /startup/variable": {
        const b = json() as { key: string; value: string };
        const v = s.vars.find((x) => x.env === b.key);
        if (!v || !v.editable) return this.err(res, 400, "The environment variable you are trying to edit is read-only.");
        v.value = b.value;
        return this.send(res, 200, { object: "egg_variable", attributes: { name: v.name, env_variable: v.env, default_value: "", server_value: v.value, is_editable: true, rules: "" } });
      }
      case "GET /activity":
        return this.send(res, 200, {
          object: "list",
          data: [{ object: "activity_log", attributes: { event: "server:power.restart", is_api: false, ip: "1.2.3.4", description: null, properties: {}, timestamp: "2026-11-11T10:00:00+00:00", relationships: { actor: { object: "user", attributes: { username: "owen" } } } } }],
        });
    }
    if (req.method === "DELETE" && sub.startsWith("/databases/")) {
      const dbId = sub.slice("/databases/".length);
      const before = s.databases.length;
      s.databases = s.databases.filter((d) => d.id !== dbId);
      return before === s.databases.length ? this.err(res, 404, "not found") : this.send(res, 204);
    }
    return this.err(res, 404, `fake panel has no route ${req.method} ${sub}`);
  }

  private wings(url: URL, raw: Buffer, req: IncomingMessage, res: ServerResponse): void {
    const s = this.servers.get(url.searchParams.get("id") ?? "");
    if (url.pathname === "/wings/api/system") return this.err(res, 401, "missing node token");
    if (!s) return this.err(res, 404, "not found");
    if (url.pathname === "/wings/download" && url.searchParams.get("token") === "dl") {
      const f = s.files.get(norm(url.searchParams.get("file") ?? ""));
      if (!f || f === DIR) return this.err(res, 404, "not found");
      return this.send(res, 200, f);
    }
    if (url.pathname === "/wings/upload" && url.searchParams.get("token") === "up" && req.method === "POST") {
      const boundary = /boundary=(.+)$/.exec(req.headers["content-type"] ?? "")?.[1];
      if (!boundary) return this.err(res, 400, "no boundary");
      const headEnd = raw.indexOf("\r\n\r\n");
      const head = raw.subarray(0, headEnd).toString("utf8");
      const name = /filename="((?:[^"\\]|\\["\\])+)"/.exec(head)?.[1]?.replace(/\\(["\\])/g, "$1");
      const end = raw.lastIndexOf(Buffer.from(`\r\n--${boundary}--`));
      if (!name || headEnd < 0 || end < 0) return this.err(res, 400, "bad multipart");
      this.setFile(s.id, `${url.searchParams.get("directory") ?? "/"}/${name}`, new Uint8Array(raw.subarray(headEnd + 4, end)), Date.now());
      this.afterWingsUpload?.(s.id, name);
      return this.send(res, 200, "");
    }
    return this.err(res, 403, "bad signature");
  }
}
