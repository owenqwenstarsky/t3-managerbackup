/**
 * Minimal zip support for skill uploads and downloads: reads stored and
 * deflated entries (what every common tool writes), writes deflated ones.
 * No zip64, encryption or multi-disk archives.
 */
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  path: string;
  data: Buffer;
}

export class ZipError extends Error {}

/**
 * Reads every file of a zip archive. `maxEntryBytes` and `maxTotalBytes` stop
 * zip bombs before they inflate: declared and actual sizes are both checked.
 */
export function readZip(buf: Buffer, limits: { maxEntryBytes: number; maxTotalBytes: number; maxEntries: number; totalError?: string }): ZipEntry[] {
  // End of central directory: the last 22+ bytes (a comment can follow it).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("That isn't a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError("Zip64 archives aren't supported");
  if (count > limits.maxEntries) throw new ZipError(`The zip has more than ${limits.maxEntries} entries`);
  const out: ZipEntry[] = [];
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError("The zip file is damaged");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    // Bit 11: UTF-8 names. Older tools write CP437; ASCII names read the same either way.
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? "utf8" : "latin1");
    p += 46 + nameLen + extraLen + commentLen;
    const isDir = name.endsWith("/") || (externalAttrs & 0x10) !== 0;
    if (isDir) continue;
    // Symlinks (unix mode S_IFLNK) are skipped: a skill is plain files.
    if (((externalAttrs >>> 16) & 0o170000) === 0o120000) continue;
    if (flags & 0x1) throw new ZipError(`"${name}" is encrypted`);
    if (size > limits.maxEntryBytes) throw new ZipError(`"${name}" is larger than ${Math.round(limits.maxEntryBytes / 1024)} KB`);
    total += size;
    if (total > limits.maxTotalBytes) throw new ZipError(limits.totalError ?? `The zip unpacks to more than ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB`);
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new ZipError("The zip file is damaged");
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    if (start + compSize > buf.length) throw new ZipError(`"${name}" is damaged`);
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: limits.maxEntryBytes + 1 });
      } catch {
        throw new ZipError(`"${name}" couldn't be unpacked`);
      }
    } else throw new ZipError(`"${name}" uses a compression method that isn't supported`);
    if (data.length !== size) throw new ZipError(`"${name}" is damaged`);
    out.push({ path: name, data });
  }
  return out;
}

/** Builds a zip archive (deflated entries, UTF-8 names). */
export function writeZip(entries: ZipEntry[], mtime = new Date()): Buffer {
  const time = ((mtime.getHours() << 11) | (mtime.getMinutes() << 5) | (mtime.getSeconds() >> 1)) & 0xffff;
  const date = (((mtime.getFullYear() - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate()) & 0xffff;
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.path, "utf8");
    const comp = deflateRawSync(e.data);
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // made by unix, so the mode below counts
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(((0o100644 << 16) >>> 0) as number, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + comp.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}
