import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

export interface PushRef { old: string; new: string; ref: string }
export const BLOCK_REASON = "blocked by T3 Manager: push to a branch and open a pull request";
const COMMAND_LIMIT = 1024 * 1024;

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function decodedBody(req: IncomingMessage): Readable {
  const encoding = req.headers["content-encoding"]?.toLowerCase().trim();
  if (!encoding || encoding === "identity") return req;
  if (encoding !== "gzip") throw new RequestError(415, "unsupported content encoding");
  const gunzip = createGunzip();
  req.on("error", (error) => gunzip.destroy(error));
  req.on("aborted", () => gunzip.destroy(new Error("client aborted")));
  req.pipe(gunzip);
  return gunzip;
}

/** Only the command section is buffered; the remainder retains backpressure. */
export async function receiveCommands(source: Readable): Promise<{ refs: PushRef[]; capabilities: Set<string>; body: Readable }> {
  const iterator = source.iterator({ destroyOnReturn: false });
  let pending = Buffer.alloc(0);
  let offset = 0;
  const refs: PushRef[] = [];
  const capabilities = new Set<string>();
  for (;;) {
    while (pending.length >= offset + 4) {
      const hex = pending.subarray(offset, offset + 4).toString("ascii");
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new RequestError(400, "invalid receive-pack pkt-line");
      const length = Number.parseInt(hex, 16);
      if (length === 0) {
        if (!refs.length) throw new RequestError(400, "empty receive-pack commands");
        const prefix = pending;
        const body = Readable.from((async function* () {
          yield prefix;
          for (;;) { const next = await iterator.next(); if (next.done) break; yield next.value; }
        })());
        return { refs, capabilities, body };
      }
      if (length < 4 || offset + length > COMMAND_LIMIT) throw new RequestError(413, "receive-pack command section too large or invalid");
      if (pending.length < offset + length) break;
      const command = pending.subarray(offset + 4, offset + length).toString("utf8");
      const [line, caps] = command.split("\0");
      const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (refs\/[^\s\0]+)\n?$/.exec(line ?? "");
      if (!match) throw new RequestError(400, "invalid receive-pack ref command");
      if (caps !== undefined) {
        if (refs.length) throw new RequestError(400, "unexpected receive-pack capabilities");
        for (const cap of caps.trim().split(/\s+/)) capabilities.add(cap);
      }
      refs.push({ old: match[1]!, new: match[2]!, ref: match[3]! });
      offset += length;
    }
    if (offset > COMMAND_LIMIT) throw new RequestError(413, "receive-pack command section too large");
    const next = await iterator.next();
    if (next.done) throw new RequestError(400, "incomplete receive-pack commands");
    pending = Buffer.concat([pending, Buffer.from(next.value)]);
  }
}

export function pkt(data: string | Buffer): Buffer {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([Buffer.from((buffer.length + 4).toString(16).padStart(4, "0")), buffer]);
}

export function refusedPush(refs: PushRef[], protectedRefs: Set<string>, sideband: boolean): Buffer {
  const report = Buffer.concat([
    pkt("unpack ok\n"),
    ...refs.map(({ ref }) => pkt(`ng ${ref} ${protectedRefs.has(ref) ? BLOCK_REASON : "blocked: another ref in this push was refused"}\n`)),
    Buffer.from("0000"),
  ]);
  if (!sideband) return report;
  const packets: Buffer[] = [];
  for (let at = 0; at < report.length; at += 65515) packets.push(pkt(Buffer.concat([Buffer.from([1]), report.subarray(at, at + 65515)])));
  return Buffer.concat([...packets, Buffer.from("0000")]);
}

export async function readJsonBody(source: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > COMMAND_LIMIT) throw new RequestError(413, "JSON body exceeds 1 MiB");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
