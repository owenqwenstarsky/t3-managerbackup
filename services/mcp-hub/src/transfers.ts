/**
 * One-time transfer links. The hub can't read files inside an environment
 * (or write them there), so a tool hands the agent a link and a curl command;
 * the agent's curl streams the file through the hub. A link is single use,
 * expires after a few minutes, belongs to the environment that asked for it,
 * and carries everything the transfer needs (server, path, size cap), so the
 * request itself chooses nothing. Any module can use it.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ToolError } from "./errors.js";

export const TICKET_TTL_MS = 5 * 60_000;
const MAX_TICKETS_PER_ENV = 50;

interface BaseTicket {
  env: string;
  module: string;
  /** What it moves, for logs ("ptero upload Lobby:/plugins/x.jar"). */
  label: string;
  describe?: (e: unknown) => string;
}

export interface UploadSpec extends BaseTicket {
  maxBytes: number;
  /** Receives the request body (exactly `size` bytes) and returns the JSON result curl prints. */
  handle(body: Readable, size: number): Promise<unknown>;
}

export interface DownloadSpec extends BaseTicket {
  open(): Promise<{ body: ReadableStream<Uint8Array> | Readable; size?: number; name: string }>;
}

type Ticket = ({ kind: "upload" } & UploadSpec) | ({ kind: "download" } & DownloadSpec);

export interface TicketLink {
  id: string;
  url: string;
  expiresAt: number;
}

export interface TransferOptions {
  publicUrl: () => string;
  ttlMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface ScopedTransfers {
  createUpload(spec: Omit<UploadSpec, "env" | "module">): TicketLink;
  createDownload(spec: Omit<DownloadSpec, "env" | "module">): TicketLink;
}

export class TransferService {
  private readonly tickets = new Map<string, Ticket & { expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: TransferOptions) {
    this.ttlMs = opts.ttlMs ?? TICKET_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  scope(env: string, module: string, isAuthorized: () => boolean): ScopedTransfers {
    const add = (ticket: Ticket) => {
      if (!isAuthorized()) throw new ToolError("Transfer permissions changed. Request a new link with the current configuration.");
      return this.add(ticket);
    };
    return {
      createUpload: (spec) => add({ kind: "upload", ...spec, env, module }),
      createDownload: (spec) => add({ kind: "download", ...spec, env, module }),
    };
  }

  get pending(): number {
    this.sweep();
    return this.tickets.size;
  }

  revoke(shouldRevoke: (env: string, module: string) => boolean): void {
    for (const [id, t] of this.tickets) {
      if (shouldRevoke(t.env, t.module)) this.tickets.delete(id);
    }
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(id);
  }

  private add(t: Ticket): TicketLink {
    this.sweep();
    const mine = [...this.tickets.values()].filter((x) => x.env === t.env).length;
    if (mine >= MAX_TICKETS_PER_ENV) throw new Error("too many unused transfer links; use or let the earlier ones expire (5 minutes)");
    const id = randomBytes(24).toString("base64url");
    const expiresAt = this.now() + this.ttlMs;
    this.tickets.set(id, { ...t, expiresAt });
    return { id, url: `${this.opts.publicUrl().replace(/\/+$/, "")}/transfer/${id}`, expiresAt };
  }

  /** Takes a ticket (single use). */
  private take(id: string, kind: Ticket["kind"]): Ticket | undefined {
    this.sweep();
    const t = this.tickets.get(id);
    if (!t || t.kind !== kind) return undefined;
    this.tickets.delete(id);
    return t;
  }

  /** Handles PUT/POST (upload) and GET (download) on /transfer/<id>. */
  async serve(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const method = req.method ?? "GET";
    if (method === "PUT" || method === "POST") return this.serveUpload(req, res, id);
    if (method === "GET") return this.serveDownload(res, id);
    sendJson(res, 405, { error: "use PUT (curl -T) to upload or GET to download" });
  }

  private async serveUpload(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const t = this.take(id, "upload");
    if (!t || t.kind !== "upload") {
      req.resume();
      return sendJson(res, 404, { error: "This upload link is unknown, used or expired. Ask the tool for a new one." });
    }
    const size = Number(req.headers["content-length"]);
    if (!req.headers["content-length"] || !Number.isSafeInteger(size) || size < 0) {
      req.resume();
      return sendJson(res, 411, { error: "Send the file with its length: curl -T <file> <url>. Ask the tool for a new link." });
    }
    if (size > t.maxBytes) {
      req.resume();
      return sendJson(res, 413, { error: `The file is ${size} bytes; the limit is ${t.maxBytes}. Ask the tool for a new link once it's smaller.` });
    }
    try {
      const result = await t.handle(req, size);
      this.opts.log?.(`transfer done: ${t.label} (${size} bytes, env ${t.env})`);
      sendJson(res, 200, result);
    } catch (e) {
      req.resume();
      this.opts.log?.(`transfer failed: ${t.label}: ${(e as Error).message}`);
      sendJson(res, 502, { error: t.describe ? t.describe(e) : (e as Error).message });
    }
  }

  private async serveDownload(res: ServerResponse, id: string): Promise<void> {
    const t = this.take(id, "download");
    if (!t || t.kind !== "download") {
      return sendJson(res, 404, { error: "This download link is unknown, used or expired. Ask the tool for a new one." });
    }
    let opened: Awaited<ReturnType<DownloadSpec["open"]>>;
    try {
      opened = await t.open();
    } catch (e) {
      return sendJson(res, 502, { error: t.describe ? t.describe(e) : (e as Error).message });
    }
    const name = opened.name.replace(/[\u0000-\u001f\u007f\p{Surrogate}]/gu, "_");
    const fallbackName = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const encodedName = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
    };
    if (opened.size !== undefined) headers["Content-Length"] = String(opened.size);
    res.writeHead(200, headers);
    const body = opened.body instanceof Readable ? opened.body : Readable.fromWeb(opened.body as import("node:stream/web").ReadableStream);
    try {
      await pipeline(body, res);
      this.opts.log?.(`transfer done: ${t.label} (env ${t.env})`);
    } catch (e) {
      this.opts.log?.(`transfer failed: ${t.label}: ${(e as Error).message}`);
      res.destroy();
    }
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = `${JSON.stringify(body, null, 2)}\n`;
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}
