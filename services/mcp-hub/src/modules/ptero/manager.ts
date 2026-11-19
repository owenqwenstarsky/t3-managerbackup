/**
 * What the ptero tools do, on top of the panel client. Every method resolves
 * the server through the allowlist first (scope.resolve), so unlisted servers
 * can't be reached and read-only ones can't be changed.
 */
import { createHash, randomUUID } from "node:crypto";
import { compose, Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolError } from "../../errors.js";
import { formatAge, formatBytes, shq, truncateMiddle } from "../../output.js";
import type { ScopedTransfers } from "../../transfers.js";
import type { PteroConfig, ServerEntry } from "./config.js";
import { ConsoleSession, type WsFactory } from "./console.js";
import { describeDatabase } from "./db.js";
import { compileLinear } from "./regex.js";
import {
  applyEdit,
  decodeText,
  encodeText,
  globToRegExp,
  guardPath,
  isBinary,
  joinPath,
  LineSelector,
  type LineQuery,
  normalizePath,
  selectLines,
  snippet,
  splitLines,
  splitPath,
  syntaxWarning,
  WORLD_MARKERS,
  worldNames,
  holdsWorld,
} from "./files.js";
import { describeError, HttpPanelClient, PanelError, type FileEntry, type PanelClient, type PowerSignal } from "./panel.js";
import { resolve, type Need } from "./scope.js";

/** Files up to this size are read through the panel; bigger ones stream from Wings. */
export const CONTENTS_LIMIT = 4 * 1024 * 1024;
export const STREAM_READ_LIMIT = 512 * 1024 * 1024;
export const UPLOAD_LIMIT = 100 * 1024 * 1024;
export const WRITE_LIMIT = 1024 * 1024;
export const MAX_LIST = 500;
const CONSOLE_LIMIT = 16 * 1024;

export interface ManagerDeps {
  clientFor?: (cfg: PteroConfig) => PanelClient;
  wsFactory?: WsFactory;
  now?: () => number;
  sessions?: Set<ConsoleSession>;
}

export type Progress = (message: string) => void;

const compile = compileLinear;

function is404(e: unknown): boolean {
  return e instanceof PanelError && e.status === 404;
}

function pct(used: number, limit: number): string {
  return limit > 0 ? ` (${Math.round((used / limit) * 100)}% of ${formatBytes(limit)})` : " (no limit)";
}

function consoleText(lines: string[], max = CONSOLE_LIMIT): string {
  return lines.length ? truncateMiddle(lines.join("\n"), max) : "(no output)";
}

/** Longest line kept from a streamed file; the rest of a longer line is dropped. */
export const MAX_STREAM_LINE_CHARS = 64 * 1024;

/**
 * Splits a byte stream into lines, stopping after maxBytes. Lines are cut at
 * maxLineChars, so a huge file without newlines can't pile up in memory.
 */
export async function* linesOf(stream: AsyncIterable<Uint8Array>, maxBytes: number, maxLineChars = MAX_STREAM_LINE_CHARS): AsyncGenerator<string> {
  const dec = new TextDecoder("utf-8");
  let rest = "";
  /** The current line was already cut; drop text until its newline. */
  let skipping = false;
  let seen = 0;
  let first = true;
  for await (const chunk of stream) {
    if (first) {
      first = false;
      if (chunk.subarray(0, 8192).includes(0)) throw new ToolError("This is a binary file; it can't be shown as text. Use ptero_download_file to fetch it.");
    }
    seen += chunk.length;
    const text = dec.decode(chunk, { stream: true });
    const parts = text.split("\n");
    const tail = parts.pop() ?? "";
    for (const p of parts) {
      if (!skipping) rest += p;
      yield rest.endsWith("\r") ? rest.slice(0, -1) : rest;
      rest = "";
      skipping = false;
    }
    if (!skipping) rest += tail;
    if (rest.length > maxLineChars) {
      // Yielded once the newline arrives (or at the end), like any other line.
      rest = rest.slice(0, maxLineChars);
      skipping = true;
    }
    if (seen >= maxBytes) {
      yield `… [stopped reading after ${formatBytes(maxBytes)}]`;
      return;
    }
  }
  if (!skipping) rest += dec.decode();
  if (rest) yield rest;
}

export class PteroManager {
  readonly client: PanelClient;
  private readonly now: () => number;

  constructor(
    readonly cfg: PteroConfig,
    readonly transfers: ScopedTransfers,
    private readonly deps: ManagerDeps = {},
  ) {
    this.client = deps.clientFor ? deps.clientFor(cfg) : new HttpPanelClient(cfg.panelUrl, cfg.apiKey);
    this.now = deps.now ?? Date.now;
  }

  srv(ref: string, need: Need): ServerEntry {
    return resolve(this.cfg, ref, need);
  }

  private openConsole(s: ServerEntry): Promise<ConsoleSession> {
    return ConsoleSession.open(this.client, s.id, { origin: this.cfg.panelUrl, wsFactory: this.deps.wsFactory, registry: this.deps.sessions });
  }

  /** The entry for `path`, or undefined when it (or its folder) doesn't exist. */
  async stat(id: string, path: string): Promise<FileEntry | undefined> {
    const { dir, name } = splitPath(path);
    if (path === "/") return { name: "/", mode: "", size: 0, isFile: false, isSymlink: false, mimetype: "inode/directory", modifiedAt: 0 };
    try {
      return (await this.client.listFiles(id, dir)).find((f) => f.name === name);
    } catch (e) {
      if (is404(e)) return undefined;
      throw e;
    }
  }

  async ensureDir(id: string, dir: string): Promise<void> {
    const d = normalizePath(dir);
    if (d === "/") return;
    const st = await this.stat(id, d);
    if (st && !st.isFile) return;
    if (st?.isFile) throw new ToolError(`${d} is a file, not a folder.`);
    const { dir: parent, name } = splitPath(d);
    await this.ensureDir(id, parent);
    await this.client.createFolder(id, parent, name);
  }

  // ------------------------------------------------------------ read --

  async listServers(withStatus: boolean): Promise<string> {
    if (!this.cfg.servers.length) return "No servers are available to you. An admin adds them in the T3 Manager dashboard (Settings → Pterodactyl).";
    const rows = await Promise.all(
      this.cfg.servers.map(async (s) => {
        let status = "";
        if (withStatus) {
          try {
            const r = await this.client.resources(s.id);
            status = ` — ${r.state}${r.suspended ? " (suspended)" : ""}, cpu ${r.cpuAbsolute.toFixed(0)}%, mem ${formatBytes(r.memoryBytes)}${r.state === "running" ? `, up ${formatAge(r.uptimeMs)}` : ""}`;
          } catch (e) {
            status = ` — status unavailable: ${describeError(e)}`;
          }
        }
        return `- ${s.name} [id ${s.id}, ${s.mode}]${status}`;
      }),
    );
    return `Servers you can use (read-only ones can be inspected but not changed):\n${rows.join("\n")}`;
  }

  async status(ref: string): Promise<Record<string, unknown>> {
    const s = this.srv(ref, "read");
    const [d, r] = await Promise.all([this.client.server(s.id), this.client.resources(s.id)]);
    const memLimit = d.limits.memoryMb * 1024 * 1024;
    const diskLimit = d.limits.diskMb * 1024 * 1024;
    return {
      name: s.name,
      id: s.id,
      yourAccess: s.mode,
      state: r.state,
      suspended: r.suspended || d.suspended,
      installing: d.installing,
      transferring: d.transferring,
      uptime: r.state === "running" ? formatAge(r.uptimeMs) : null,
      cpu: `${r.cpuAbsolute.toFixed(1)}%${d.limits.cpuPercent ? ` of ${d.limits.cpuPercent}%` : " (no limit)"}`,
      memory: `${formatBytes(r.memoryBytes)}${pct(r.memoryBytes, memLimit)}`,
      disk: `${formatBytes(r.diskBytes)}${pct(r.diskBytes, diskLimit)}`,
      network: `rx ${formatBytes(r.rxBytes)}, tx ${formatBytes(r.txBytes)}`,
      address: d.allocation ? `${d.allocation.alias ?? d.allocation.ip}:${d.allocation.port}` : null,
      node: d.node,
      dockerImage: d.dockerImage,
      startupCommand: d.invocation,
      databaseLimit: d.databaseLimit,
      readyPattern: s.readyPattern ?? null,
      panelPermissions: d.permissions,
    };
  }

  async consoleLogs(ref: string, lines: number, filter?: string): Promise<string> {
    const s = this.srv(ref, "read");
    const re = compile(filter, "filter");
    const r = await this.client.resources(s.id);
    if (r.state === "offline") {
      return `${s.name} is offline, so the node has no live console. Read the last run's log instead: ptero_read_file path=/logs/latest.log tail=${lines}.`;
    }
    const session = await this.openConsole(s);
    try {
      let out = await session.history();
      if (re) out = out.filter((l) => re.test(l));
      out = out.slice(-lines);
      return `${s.name} (${r.state}) — last ${out.length} console line(s)${re ? ` matching /${filter}/` : ""} (the node keeps about 150; older output is in /logs/):\n${consoleText(out)}`;
    } finally {
      session.close();
    }
  }

  async waitFor(ref: string, o: { state?: string; consoleRegex?: string; timeoutSec: number }, progress?: Progress): Promise<CallToolResult> {
    const s = this.srv(ref, "read");
    const re = compile(o.consoleRegex, "console_regex");
    if (!o.state && !re) throw new ToolError("Give a state, a console_regex, or both.");
    const session = await this.openConsole(s);
    try {
      const from = session.cursor;
      if (!session.state) session.state = (await this.client.resources(s.id)).state;
      const started = this.now();
      const done = () => (!o.state || session.state === o.state) && (!re || session.linesSince(from).some((l) => re.test(l)));
      const res = await session.waitUntil(done, o.timeoutSec * 1000, () => progress?.(`waiting: state ${session.state ?? "?"}, ${Math.round((this.now() - started) / 1000)}s`));
      const lines = session.linesSince(from).slice(-50);
      const head = res.met
        ? `Condition met after ${Math.round((this.now() - started) / 1000)}s. State: ${session.state}.`
        : `${res.timedOut ? `Timed out after ${o.timeoutSec}s` : "The console connection closed"}. State: ${session.state ?? "unknown"}.`;
      return { isError: !res.met, content: [{ type: "text", text: `${head}\nConsole since waiting:\n${consoleText(lines)}` }] };
    } finally {
      session.close();
    }
  }

  async listFiles(ref: string, path: string, pattern?: string): Promise<string> {
    const s = this.srv(ref, "read");
    const dir = normalizePath(path);
    const re = pattern ? globToRegExp(pattern) : undefined;
    let entries = await this.client.listFiles(s.id, dir);
    entries = entries.filter((f) => !re || re.test(f.name));
    entries.sort((a, b) => Number(a.isFile) - Number(b.isFile) || a.name.localeCompare(b.name));
    const now = this.now();
    const rows = entries.slice(0, MAX_LIST).map((f) => {
      const kind = f.isFile ? (f.isSymlink ? "link" : "file") : "dir ";
      const size = f.isFile ? formatBytes(f.size).padStart(9) : "".padStart(9);
      return `${kind} ${size}  ${formatAge(now - f.modifiedAt).padStart(6)} ago  ${f.name}${f.isFile ? "" : "/"}`;
    });
    const more = entries.length > MAX_LIST ? `\n… ${entries.length - MAX_LIST} more (use pattern to narrow)` : "";
    return `${s.name}:${dir} — ${entries.length} entr${entries.length === 1 ? "y" : "ies"}${re ? ` matching ${pattern}` : ""}\n${rows.join("\n") || "(empty)"}${more}`;
  }

  /** Reads text from a server file, through the panel or streamed from Wings. */
  private async selectFrom(s: ServerEntry, path: string, st: FileEntry, q: LineQuery): Promise<{ sel: LineSelector; complete: boolean }> {
    const gz = /\.gz$/i.test(path);
    if (!gz && st.size <= CONTENTS_LIMIT) {
      const bytes = await this.client.fileContents(s.id, path);
      if (isBinary(bytes)) throw new ToolError(`${path} is a binary file; it can't be shown as text. Use ptero_download_file to fetch it.`);
      return { sel: selectLines(decodeText(bytes).text, q), complete: true };
    }
    const url = await this.client.downloadUrl(s.id, path);
    const { body } = await this.client.wingsDownload(url);
    const source = Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
    const stream = gz ? compose(source, createGunzip()) : source;
    const sel = new LineSelector(q);
    let complete = true;
    try {
      for await (const line of linesOf(stream, STREAM_READ_LIMIT)) {
        if (!sel.feed(line)) {
          complete = false;
          break;
        }
      }
    } catch (e) {
      if (e instanceof ToolError) throw e;
      if (gz && (e as NodeJS.ErrnoException).code?.startsWith("Z_")) throw new ToolError(`${path} isn't a valid gzip file.`);
      throw e;
    } finally {
      stream.destroy();
    }
    return { sel, complete };
  }

  async readFile(ref: string, rawPath: string, o: { offset?: number; limit?: number; tail?: number; grep?: string; context?: number }): Promise<string> {
    const s = this.srv(ref, "read");
    const path = normalizePath(rawPath);
    const st = await this.stat(s.id, path);
    if (!st) throw new ToolError(`${path} doesn't exist on ${s.name}. List the folder with ptero_list_files.`);
    if (!st.isFile) throw new ToolError(`${path} is a folder; use ptero_list_files.`);
    const q: LineQuery = { offset: o.offset, limit: o.limit ?? (o.grep ? 200 : 2000), tail: o.tail, grep: compile(o.grep, "grep"), context: o.context };
    const { sel, complete } = await this.selectFrom(s, path, st, q);
    const lines = sel.result();
    const range = sel.range();
    const total = complete ? `${sel.total}` : `${sel.total}+`;
    const parts = [
      `${s.name}:${path} — ${formatBytes(st.size)}, modified ${formatAge(this.now() - st.modifiedAt)} ago, ${total} lines` +
        (range ? `; showing ${range[0]}-${range[1]}` : "") +
        (q.grep ? `; ${sel.matches} match(es) for /${o.grep}/${q.tail ? ` in the last ${q.tail} lines` : ""}` : ""),
    ];
    parts.push(lines.length ? lines.join("\n") : q.grep ? "(no matching lines)" : sel.total === 0 ? "(empty file)" : "(no lines in that range)");
    if (sel.truncated) parts.push(`… output cut at 100 KB; read further with offset/limit${q.grep ? " or a narrower grep" : ""}.`);
    else if (!complete && !q.grep && !q.tail) parts.push(`… more lines follow; continue with offset=${(range?.[1] ?? 0) + 1}.`);
    return parts.join("\n");
  }

  async downloadFile(ref: string, rawPath: string, localPath?: string): Promise<string> {
    const s = this.srv(ref, "read");
    const path = normalizePath(rawPath);
    const st = await this.stat(s.id, path);
    if (!st) throw new ToolError(`${path} doesn't exist on ${s.name}.`);
    if (!st.isFile) throw new ToolError(`${path} is a folder. Compress it first (ptero_compress, full access only) or download its files one by one.`);
    const local = localPath || `./${st.name}`;
    const link = this.transfers.createDownload({
      label: `ptero download ${s.name}:${path}`,
      describe: describeError,
      open: async () => {
        const { body, size } = await this.client.wingsDownload(await this.client.downloadUrl(s.id, path));
        return { body, size, name: st.name };
      },
    });
    return [
      `Download link for ${s.name}:${path} (${formatBytes(st.size)}). Run this in your shell now (single use, expires in 5 minutes):`,
      "",
      `curl --fail -sS -o ${shq(local)} ${shq(link.url)}`,
    ].join("\n");
  }

  async listDatabases(ref: string, showCredentials: boolean): Promise<Record<string, unknown>> {
    const s = this.srv(ref, showCredentials ? "full" : "read");
    const dbs = await this.client.databases(s.id, showCredentials);
    return {
      server: s.name,
      databases: dbs.map((d) => describeDatabase(d, showCredentials)),
      note: showCredentials
        ? "The host is as seen from the game server. Use these only to configure this server's plugins; don't put them in repositories, commits or anywhere else."
        : "Passwords are hidden; pass show_credentials: true (full access only) when you need to configure a plugin.",
    };
  }

  async getStartup(ref: string): Promise<Record<string, unknown>> {
    const s = this.srv(ref, "read");
    const st = await this.client.startup(s.id);
    return {
      server: s.name,
      startupCommand: st.startupCommand,
      rawStartupCommand: st.rawStartupCommand,
      dockerImages: st.dockerImages,
      variables: st.variables.map((v) => ({
        key: v.envVariable,
        name: v.name,
        value: v.serverValue ?? v.defaultValue,
        default: v.defaultValue,
        editable: v.isEditable,
        rules: v.rules,
        description: v.description,
      })),
    };
  }

  async activity(ref: string, limit: number): Promise<string> {
    const s = this.srv(ref, "read");
    let entries: Awaited<ReturnType<PanelClient["activity"]>>;
    try {
      entries = await this.client.activity(s.id, limit);
    } catch (e) {
      if (is404(e)) return "This panel doesn't have an activity log (it needs Pterodactyl 1.11 or newer).";
      throw e;
    }
    if (!entries.length) return `No activity recorded for ${s.name}.`;
    const rows = entries.map((a) => {
      const props = Object.entries(a.properties)
        .filter(([, v]) => typeof v === "string" || typeof v === "number")
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      return `${a.timestamp}  ${a.event}${a.actor ? ` by ${a.actor}` : ""}${a.isApi ? " (API)" : ""}${props ? `  ${props}` : ""}`;
    });
    return `Recent activity on ${s.name} (newest first):\n${rows.join("\n")}`;
  }

  async diagnose(ref: string, consoleLines: number): Promise<string> {
    const s = this.srv(ref, "read");
    const out: string[] = [];
    const next: string[] = [];
    const status = await this.status(ref);
    out.push(`## ${s.name} (${s.id}, ${s.mode})`);
    out.push(
      `State: ${status.state}${status.suspended ? " (SUSPENDED)" : ""}${status.installing ? " (installing)" : ""}${status.uptime ? `, up ${status.uptime}` : ""}`,
      `CPU ${status.cpu}; memory ${status.memory}; disk ${status.disk}`,
    );
    if (/\((9\d|1\d\d)% of/.test(String(status.memory))) out.push("! Memory is nearly at its limit: expect lag, crashes or the OOM killer.");
    if (/\((9\d|1\d\d)% of/.test(String(status.disk))) out.push("! Disk is nearly full: saves and logs may fail.");

    if (status.state !== "offline") {
      try {
        const session = await this.openConsole(s);
        try {
          const lines = (await session.history()).slice(-consoleLines);
          out.push("", `## Console (last ${lines.length} lines)`, consoleText(lines, 8 * 1024));
        } finally {
          session.close();
        }
      } catch (e) {
        out.push("", `## Console\nunavailable: ${describeError(e)}`);
      }
    }

    try {
      const crashes = (await this.client.listFiles(s.id, "/crash-reports")).filter((f) => f.isFile).sort((a, b) => b.modifiedAt - a.modifiedAt);
      if (crashes.length) {
        out.push("", "## Crash reports (newest first)");
        for (const c of crashes.slice(0, 3)) out.push(`- /crash-reports/${c.name} (${formatAge(this.now() - c.modifiedAt)} ago)`);
        next.push(`read the newest crash report: /crash-reports/${crashes[0]?.name}`);
      }
    } catch (e) {
      if (!is404(e)) out.push("", `## Crash reports\nunavailable: ${describeError(e)}`);
    }
    try {
      const jvm = (await this.client.listFiles(s.id, "/")).filter((f) => f.isFile && /^hs_err_pid\d+\.log$/.test(f.name)).sort((a, b) => b.modifiedAt - a.modifiedAt);
      if (jvm.length) {
        out.push("", "## JVM crash logs");
        for (const c of jvm.slice(0, 3)) out.push(`- /${c.name} (${formatAge(this.now() - c.modifiedAt)} ago)`);
        next.push(`read /${jvm[0]?.name} (the JVM itself crashed: often memory or a native library)`);
      }
    } catch {
      // the root listing failing is already visible elsewhere
    }

    const log = "/logs/latest.log";
    try {
      const st = await this.stat(s.id, log);
      if (st?.isFile) {
        const { sel } = await this.selectFrom(s, log, st, {
          tail: 400,
          grep: /\b(ERROR|SEVERE|FATAL|WARN(ING)?)\b|Exception|Caused by:|Could not|Failed to|OutOfMemory/i,
          limit: 60,
        });
        const lines = sel.result();
        out.push("", `## Problems in ${log} (last 400 lines; modified ${formatAge(this.now() - st.modifiedAt)} ago)`);
        out.push(lines.length ? truncateMiddle(lines.join("\n"), 12 * 1024) : "(no errors or warnings)");
        if (lines.length) next.push(`read around those lines: ptero_read_file path=${log} offset=<line - 20> limit=80`);
      }
    } catch (e) {
      out.push("", `## ${log}\nunavailable: ${describeError(e)}`);
    }
    if (status.state === "offline") next.unshift("the server is offline; the log above is from its last run");
    next.push("check the config of any plugin named in the errors (/plugins/<Plugin>/config.yml)");
    out.push("", "## Next", ...next.map((n) => `- ${n}`));
    return out.join("\n");
  }

  // ------------------------------------------------------- full access --

  async sendCommand(ref: string, command: string, waitSeconds: number, untilRegex: string | undefined, progress?: Progress): Promise<string> {
    const s = this.srv(ref, "full");
    const cmd = command.trim();
    if (!cmd) throw new ToolError("The command is empty.");
    if (/[\r\n]/.test(cmd)) throw new ToolError("Send one command per call (no newlines).");
    if (/^\/?(?:[a-z0-9_.-]+:)?(stop|end|restart)(\s|$)/i.test(cmd)) throw new ToolError("Use ptero_power to stop or restart the server, so the panel handles it properly.");
    const re = compile(untilRegex, "until_regex");
    const r = await this.client.resources(s.id);
    if (r.state !== "running" && r.state !== "starting") throw new ToolError(`${s.name} is ${r.state}; start it first (ptero_power signal=start).`);
    const session = await this.openConsole(s);
    try {
      const from = session.cursor;
      await this.client.command(s.id, cmd);
      const done = re ? () => session.linesSince(from).some((l) => re.test(l)) : () => false;
      const res = await session.waitUntil(done, waitSeconds * 1000, () => progress?.(`collecting output for "${cmd}"`));
      const lines = session.linesSince(from);
      const tail = re && !res.met ? ` (no line matched /${untilRegex}/ within ${waitSeconds}s)` : "";
      return `Sent "${cmd}" to ${s.name}. Output${tail}:\n${consoleText(lines.slice(-500))}`;
    } finally {
      session.close();
    }
  }

  async power(
    ref: string,
    o: { signal: PowerSignal; confirm?: boolean; wait: boolean; untilRegex?: string; timeoutSec: number },
    progress?: Progress,
  ): Promise<CallToolResult> {
    const s = this.srv(ref, "full");
    if (o.signal === "kill" && o.confirm !== true) {
      throw new ToolError(
        "kill ends the server process immediately without saving worlds or plugin data. Ask the user first; if they agree (or already asked for it), call again with confirm: true. Prefer signal=stop.",
      );
    }
    const stopping = o.signal === "stop" || o.signal === "kill";
    const before = await this.client.resources(s.id);
    // The panel's state can lag behind the node's, e.g. right after a stop. Whenever it would make
    // us do nothing ("already running/offline") or the server is still stopping, ask the node's
    // console for the live state before deciding.
    const noop = stopping ? before.state === "offline" : o.signal === "start" && (before.state === "running" || before.state === "starting");
    const check = noop || (!stopping && before.state === "stopping");
    if (!o.wait && !check) {
      await this.client.power(s.id, o.signal);
      return { content: [{ type: "text", text: `Sent ${o.signal} to ${s.name} (was ${before.state}). Use ptero_wait_for or ptero_server_status to follow it.` }] };
    }
    const started = this.now();
    const elapsed = () => Math.round((this.now() - started) / 1000);
    const session = await this.openConsole(s);
    try {
      // Wings sends the live state right after auth; give it a moment to arrive.
      if (check && !session.state) await session.waitUntil(() => session.state !== undefined, 2000);
      let state = session.state ?? before.state;
      if (o.signal === "start" && (state === "running" || state === "starting")) {
        const uptime = before.uptimeMs > 0 ? `, up ${formatAge(before.uptimeMs)}` : "";
        return {
          content: [{ type: "text", text: `${s.name} is already ${state}${uptime}, so no start was sent. If you just stopped it, check ptero_server_status before assuming it's up.` }],
        };
      }
      if (stopping && state === "offline") {
        return { content: [{ type: "text", text: `${s.name} is already offline, so no ${o.signal} was sent.` }] };
      }
      let signal = o.signal;
      if (!stopping && state === "stopping") {
        // A start sent now would be refused; wait for the stop to finish first.
        progress?.(`${s.name} is still stopping; waiting for it to go offline before ${o.signal}`);
        const res = await session.waitUntil(() => session.state === "offline", o.timeoutSec * 1000, () => progress?.(`waiting for offline: state ${session.state ?? "?"}, ${elapsed()}s`));
        if (!res.met) {
          return {
            isError: true,
            content: [{ type: "text", text: `${s.name} was still ${session.state ?? "stopping"} after ${elapsed()}s, so no ${o.signal} was sent. Check ptero_diagnose; ask the user before killing it.` }],
          };
        }
        state = "offline";
        if (signal === "restart") signal = "start";
      }
      if (!o.wait) {
        await this.client.power(s.id, signal);
        return { content: [{ type: "text", text: `Sent ${signal} to ${s.name} (was ${state}). Use ptero_wait_for or ptero_server_status to follow it.` }] };
      }
      const re = signal === "start" || signal === "restart" ? compile(o.untilRegex ?? s.readyPattern, "until_regex") : undefined;
      const target = stopping ? "offline" : "running";
      session.state = state;
      const from = session.cursor;
      const remaining = () => Math.max(1000, o.timeoutSec * 1000 - (this.now() - started));
      // A restart only counts once the server has actually gone down and come back.
      let sawDown = signal !== "restart" || state === "offline";
      await this.client.power(s.id, signal);
      const done = () => {
        if (!sawDown && session.state !== "running") sawDown = true;
        if (!sawDown || session.state !== target) return false;
        return !re || session.linesSince(from).some((l) => re.test(l));
      };
      const res = await session.waitUntil(done, remaining(), () => progress?.(`${signal}: state ${session.state ?? "?"}, ${elapsed()}s`));
      let note = "";
      if (res.met && stopping) note = await this.panelAgrees(s.id, "offline");
      const lines = session.linesSince(from).slice(-30);
      const head = res.met
        ? `${s.name}: ${signal} done in ${elapsed()}s; state ${session.state}${re ? ` and the console matched /${re.source}/` : ""}.${note}`
        : `${s.name}: ${signal} sent, but ${res.timedOut ? `after ${o.timeoutSec}s` : "when the console closed"} the state is ${session.state ?? "unknown"}${re ? ` (waiting for /${re.source}/)` : ""}. Check the output below and ptero_diagnose.`;
      return { isError: !res.met, content: [{ type: "text", text: `${head}\nLast console lines:\n${consoleText(lines)}` }] };
    } finally {
      session.close();
    }
  }

  /**
   * Waits briefly until the panel's API reports `state` too, so the next call (e.g. a start right
   * after a stop) doesn't act on a stale state. Returns a note for the result when it never does.
   */
  private async panelAgrees(id: string, state: string, maxMs = 15_000, stepMs = 500): Promise<string> {
    const until = Date.now() + maxMs;
    let seen = "unknown";
    for (;;) {
      try {
        seen = (await this.client.resources(id)).state;
      } catch {
        // keep trying until the deadline
      }
      if (seen === state || Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return seen === state ? "" : ` The panel still reports ${seen} (its state lags the node's); check ptero_server_status before the next power action.`;
  }

  async editFile(ref: string, rawPath: string, oldString: string, newString: string, replaceAll: boolean): Promise<string> {
    const s = this.srv(ref, "full");
    const path = normalizePath(rawPath);
    const read = async () => {
      try {
        return await this.client.fileContents(s.id, path);
      } catch (e) {
        if (e instanceof PanelError && (e.status === 413 || (e.status === 400 && /size|large/i.test(e.message)))) {
          throw new ToolError(`${path} is too large to edit through the panel. Download it (ptero_download_file), edit it locally, and upload it back (ptero_upload_file overwrite: true).`);
        }
        throw e;
      }
    };
    const original = await read();
    if (isBinary(original)) throw new ToolError(`${path} is a binary file; it can't be edited as text.`);
    const decoded = decodeText(original);
    const result = applyEdit(decoded.text, oldString, newString, replaceAll, decoded.crlf);
    const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
    // Someone may have edited it in the panel meanwhile; don't overwrite their change.
    const again = await read();
    if (hash(again) !== hash(original)) throw new ToolError(`${path} changed while you were editing it (someone else may be editing it). Re-read it and try again.`);
    await this.client.writeFile(s.id, path, encodeText({ ...decoded, text: result.text }));
    const newLines = newString.split(/\r?\n/).length;
    const warn = syntaxWarning(path, result.text);
    return [
      `Edited ${s.name}:${path}: ${result.count} replacement${result.count === 1 ? "" : "s"} (line${result.count === 1 ? "" : "s"} ${result.lines.slice(0, 10).join(", ")}).`,
      snippet(result.text, result.lines, 3, 3, newLines),
      ...(warn ? [`Warning: ${warn}`] : []),
      "Changes apply after the plugin reloads its config or the server restarts.",
    ].join("\n");
  }

  async writeFile(ref: string, rawPath: string, content: string, overwrite: boolean): Promise<string> {
    const s = this.srv(ref, "full");
    const path = normalizePath(rawPath);
    if (path === "/") throw new ToolError("Give a file path, like /plugins/Example/config.yml.");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > WRITE_LIMIT) throw new ToolError(`The content is ${formatBytes(bytes)}; write_file takes up to ${formatBytes(WRITE_LIMIT)}. Use ptero_upload_file for bigger files.`);
    const { dir } = splitPath(path);
    const st = await this.stat(s.id, path);
    if (st && !st.isFile) throw new ToolError(`${path} is a folder.`);
    if (st && !overwrite) throw new ToolError(`${path} already exists. To change part of it use ptero_edit_file; to replace it entirely pass overwrite: true.`);
    await this.ensureDir(s.id, dir);
    await this.client.writeFile(s.id, path, content);
    const warn = syntaxWarning(path, content);
    return `${st ? "Replaced" : "Created"} ${s.name}:${path} (${formatBytes(bytes)}, ${splitLines(content).length} lines).${warn ? `\nWarning: ${warn}` : ""}`;
  }

  async uploadFile(ref: string, localPath: string, directory: string, name: string | undefined, overwrite: boolean): Promise<string> {
    const s = this.srv(ref, "full");
    const dir = normalizePath(directory);
    const fileName = name || localPath.split(/[\\/]/).filter(Boolean).pop() || "";
    if (!fileName || /[\\/]/.test(fileName) || fileName === "." || fileName === "..") throw new ToolError("Give a plain file name (name) for the upload.");
    const path = joinPath(dir, fileName);
    const checkTarget = async () => {
      const st = await this.stat(s.id, path);
      if (st && !st.isFile) throw new ToolError(`${path} is a folder.`);
      if (st && !overwrite) throw new ToolError(`${path} already exists (${formatBytes(st.size)}). Pass overwrite: true to replace it.`);
      return st;
    };
    const st = await checkTarget();
    const link = this.transfers.createUpload({
      label: `ptero upload ${s.name}:${path}`,
      maxBytes: UPLOAD_LIMIT,
      describe: describeError,
      handle: async (body, size) => {
        await this.ensureDir(s.id, dir);
        const url = await this.client.uploadUrl(s.id);
        await checkTarget();
        if (!overwrite) {
          // Wings has no conditional upload, but its rename refuses an existing
          // target: upload under a temporary name, then rename into place.
          await this.uploadNoClobber(s.id, url, dir, fileName, body, size);
          return { ok: true, server: s.name, path, size };
        }
        await this.client.wingsUpload(url, dir, fileName, body, size);
        const after = await this.stat(s.id, path);
        if (!after) throw new ToolError(`The node accepted the upload but ${path} isn't there.`);
        if (after.size !== size) throw new ToolError(`Uploaded ${size} bytes but ${path} is ${after.size} bytes; try again.`);
        return { ok: true, server: s.name, path, size };
      },
    });
    return [
      `Upload link for ${s.name}:${path}${st ? " (will replace the existing file)" : ""}. Run this in your shell now (single use, expires in 5 minutes, up to ${formatBytes(UPLOAD_LIMIT)}):`,
      "",
      `curl --fail-with-body -sS -T ${shq(localPath)} ${shq(link.url)}`,
      "",
      'It prints {"ok": true, ...} when the file is on the server.',
    ].join("\n");
  }

  private async uploadNoClobber(id: string, url: string, dir: string, fileName: string, body: Parameters<PanelClient["wingsUpload"]>[3], size: number): Promise<void> {
    // Not *.jar, so a server scanning /plugins never loads the partial file.
    const tmpName = `.${fileName}.${randomUUID().slice(0, 8)}.t3m-upload`;
    const tmpPath = joinPath(dir, tmpName);
    const path = joinPath(dir, fileName);
    const discard = () => this.client.deleteFiles(id, dir, [tmpName]).catch(() => undefined);
    try {
      await this.client.wingsUpload(url, dir, tmpName, body, size);
      const uploaded = await this.stat(id, tmpPath);
      if (!uploaded) throw new ToolError(`The node accepted the upload but ${path} isn't there.`);
      if (uploaded.size !== size) throw new ToolError(`Uploaded ${size} bytes but the node has ${uploaded.size}; try again.`);
      try {
        await this.client.rename(id, dir, [{ from: tmpName, to: fileName }]);
      } catch (e) {
        const existing = await this.stat(id, path).catch(() => undefined);
        if (existing) throw new ToolError(`${path} was created while uploading (${formatBytes(existing.size)}), so it was kept. Pass overwrite: true to replace it.`);
        throw e;
      }
    } catch (e) {
      await discard();
      throw e;
    }
    const after = await this.stat(id, path);
    if (!after) throw new ToolError(`The node accepted the upload but ${path} isn't there.`);
    if (after.size !== size) throw new ToolError(`Uploaded ${size} bytes but ${path} is ${after.size} bytes; try again.`);
  }

  async pullUrl(ref: string, url: string, directory: string, filename: string | undefined): Promise<string> {
    const s = this.srv(ref, "full");
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new ToolError(`"${url}" isn't a valid URL.`);
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolError("Only http and https URLs can be pulled.");
    if (filename !== undefined && (!filename || /[\\/]/.test(filename))) throw new ToolError("filename must be a plain file name.");
    const dir = normalizePath(directory);
    await this.ensureDir(s.id, dir);
    const before = new Set((await this.client.listFiles(s.id, dir)).map((f) => f.name));
    try {
      await this.client.pull(s.id, { url: u.toString(), directory: dir, filename, foreground: true });
    } catch (e) {
      if (e instanceof PanelError && [400, 403, 422].includes(e.status)) {
        throw new ToolError(
          `${describeError(e)} If remote downloads are disabled on that node, download the file into your environment and use ptero_upload_file instead.`,
        );
      }
      throw e;
    }
    const after = await this.client.listFiles(s.id, dir);
    const got = filename ? after.find((f) => f.name === filename) : after.find((f) => !before.has(f.name));
    return got
      ? `Downloaded ${u.host}${u.pathname} to ${s.name}:${joinPath(dir, got.name)} (${formatBytes(got.size)}).`
      : `The node downloaded ${u} into ${s.name}:${dir}, but no new file appeared (it may have replaced an existing one). Check with ptero_list_files.`;
  }

  async mkdir(ref: string, rawPath: string): Promise<string> {
    const s = this.srv(ref, "full");
    const path = normalizePath(rawPath);
    if (path === "/") return "The root folder always exists.";
    await this.ensureDir(s.id, path);
    return `Folder ${s.name}:${path} exists.`;
  }

  private async guard(id: string): Promise<(path: string) => Promise<void>> {
    let props: string | undefined;
    try {
      props = new TextDecoder().decode(await this.client.fileContents(id, "/server.properties"));
    } catch (e) {
      if (!is404(e)) throw e;
    }
    const names = worldNames(props);
    const isWorldDir = async (p: string) => {
      const entry = await this.stat(id, p);
      if (!entry || entry.isFile) return false;
      return holdsWorld(p, (dir) => this.client.listFiles(id, dir));
    };
    return (p) => guardPath(p, names, isWorldDir);
  }

  async rename(ref: string, moves: { from: string; to: string }[]): Promise<string> {
    const s = this.srv(ref, "full");
    const guard = await this.guard(s.id);
    const norm = moves.map((m) => ({ from: normalizePath(m.from), to: normalizePath(m.to) }));
    for (const m of norm) {
      await guard(m.from);
      if (m.to === "/") throw new ToolError("Can't move something onto the server root.");
    }
    await this.client.rename(
      s.id,
      "/",
      norm.map((m) => ({ from: m.from.slice(1), to: m.to.slice(1) })),
    );
    return `Moved on ${s.name}:\n${norm.map((m) => `- ${m.from} → ${m.to}`).join("\n")}`;
  }

  async copy(ref: string, rawPath: string): Promise<string> {
    const s = this.srv(ref, "full");
    const path = normalizePath(rawPath);
    const st = await this.stat(s.id, path);
    if (!st) throw new ToolError(`${path} doesn't exist on ${s.name}.`);
    if (!st.isFile) throw new ToolError(`${path} is a folder; only files can be copied (compress a folder to back it up).`);
    const { dir } = splitPath(path);
    const before = new Set((await this.client.listFiles(s.id, dir)).map((f) => f.name));
    await this.client.copy(s.id, path);
    const added = (await this.client.listFiles(s.id, dir)).find((f) => !before.has(f.name));
    return added ? `Copied ${path} to ${joinPath(dir, added.name)}.` : `Copied ${path} (the copy's name couldn't be determined; see ptero_list_files ${dir}).`;
  }

  async compress(ref: string, paths: string[]): Promise<string> {
    const s = this.srv(ref, "full");
    const norm = paths.map(normalizePath);
    const dirs = new Set(norm.map((p) => splitPath(p).dir));
    if (dirs.size !== 1) throw new ToolError("All paths must be in the same folder.");
    if (norm.includes("/")) throw new ToolError("Pick the files and folders to compress, not the root itself.");
    const root = [...dirs][0] as string;
    const archive = await this.client.compress(
      s.id,
      root,
      norm.map((p) => splitPath(p).name),
    );
    return `Created ${s.name}:${joinPath(root, archive.name)} (${formatBytes(archive.size)}).`;
  }

  async decompress(ref: string, rawPath: string): Promise<string> {
    const s = this.srv(ref, "full");
    const path = normalizePath(rawPath);
    const { dir, name } = splitPath(path);
    await this.client.decompress(s.id, dir, name);
    return `Extracted ${s.name}:${path} into ${dir} (existing files with the same names were overwritten).`;
  }

  async delete(ref: string, paths: string[], confirm: boolean | undefined): Promise<string> {
    const s = this.srv(ref, "full");
    if (confirm !== true) {
      throw new ToolError(
        "Deleting can't be undone. Ask the user first, listing what you'll delete; if they agree (or already asked for exactly this), call again with confirm: true.",
      );
    }
    const norm = [...new Set(paths.map(normalizePath))];
    const guard = await this.guard(s.id);
    for (const p of norm) await guard(p);
    const found: { path: string; entry: FileEntry }[] = [];
    const missing: string[] = [];
    for (const p of norm) {
      const st = await this.stat(s.id, p);
      if (st) found.push({ path: p, entry: st });
      else missing.push(p);
    }
    const byDir = new Map<string, string[]>();
    for (const f of found) {
      const { dir, name } = splitPath(f.path);
      byDir.set(dir, [...(byDir.get(dir) ?? []), name]);
    }
    for (const [dir, names] of byDir) await this.client.deleteFiles(s.id, dir, names);
    const lines = found.map((f) => `- ${f.path}${f.entry.isFile ? ` (${formatBytes(f.entry.size)})` : "/ (folder and everything in it)"}`);
    return [
      found.length ? `Deleted on ${s.name}:\n${lines.join("\n")}` : `Nothing deleted on ${s.name}.`,
      ...(missing.length ? [`Not found (skipped): ${missing.join(", ")}`] : []),
    ].join("\n");
  }

  async createDatabase(ref: string, name: string, remote: string): Promise<Record<string, unknown>> {
    const s = this.srv(ref, "full");
    if (!/^[A-Za-z0-9_]{1,48}$/.test(name)) throw new ToolError("Database names may use letters, digits and _ (up to 48 characters).");
    const db = await this.client.createDatabase(s.id, name, remote);
    return {
      server: s.name,
      created: describeDatabase(db, true),
      note: "The panel prefixes the name (s<id>_). Configure the plugin that needs it with these details; use the database only for this server's plugins, and keep the password out of repositories and chat.",
    };
  }

  async deleteDatabase(ref: string, database: string, confirm: boolean | undefined): Promise<string> {
    const s = this.srv(ref, "full");
    if (confirm !== true) {
      throw new ToolError("Deleting a database destroys all its data. Ask the user first; if they agree (or already asked for exactly this), call again with confirm: true.");
    }
    const dbs = await this.client.databases(s.id, false);
    const want = database.trim().toLowerCase();
    const suffixed = dbs.filter((d) => d.name.toLowerCase().endsWith(`_${want}`));
    const db = dbs.find((d) => d.id.toLowerCase() === want) ?? dbs.find((d) => d.name.toLowerCase() === want) ?? (suffixed.length === 1 ? suffixed[0] : undefined);
    if (!db && suffixed.length > 1) {
      throw new ToolError(`"${database}" matches more than one database on ${s.name} (${suffixed.map((d) => d.name).join(", ")}); nothing was deleted. Pass the full name or id.`);
    }
    if (!db) throw new ToolError(`No database "${database}" on ${s.name}. It has: ${dbs.map((d) => d.name).join(", ") || "none"}.`);
    await this.client.deleteDatabase(s.id, db.id);
    return `Deleted database ${db.name} on ${s.name}. Update any plugin config that used it.`;
  }

  async setStartupVariable(ref: string, key: string, value: string): Promise<string> {
    const s = this.srv(ref, "full");
    const st = await this.client.startup(s.id);
    const v = st.variables.find((x) => x.envVariable === key) ?? st.variables.find((x) => x.envVariable.toLowerCase() === key.toLowerCase());
    if (!v) throw new ToolError(`No startup variable "${key}" on ${s.name}. Variables: ${st.variables.map((x) => x.envVariable).join(", ") || "none"}.`);
    if (!v.isEditable) throw new ToolError(`${v.envVariable} (${v.name}) isn't editable on this server.`);
    const old = v.serverValue ?? v.defaultValue;
    const updated = await this.client.setStartupVariable(s.id, v.envVariable, value);
    return `${s.name}: ${v.envVariable} changed from "${old}" to "${updated.serverValue ?? value}". It applies on the next restart.`;
  }
}
