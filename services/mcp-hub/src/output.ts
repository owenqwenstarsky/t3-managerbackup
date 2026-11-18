/** Output shaping for tool results: agents get the start and the end of long output. */

export const STREAM_LIMIT = 16 * 1024;

/** Keeps `head` bytes of the start and the rest of `limit` from the end. */
export function truncateMiddle(text: string, limit = STREAM_LIMIT, head = Math.floor(limit / 4)): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return text;
  const tail = limit - head;
  const omitted = buf.length - head - tail;
  return `${buf.subarray(0, head).toString("utf8")}\n… [${omitted} bytes omitted] …\n${buf.subarray(buf.length - tail).toString("utf8")}`;
}

/** Single-quotes a string for POSIX sh. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d`;
}

// CSI/OSC sequences and the stray control characters game consoles emit.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}
