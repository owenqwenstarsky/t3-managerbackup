import Docker from "dockerode";
import { Duplex, PassThrough, Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { config } from "./config.js";
import type { ImageInfo, ImageToolchains } from "./shared/types.js";

export const docker = new Docker({ socketPath: config.dockerSocket });

export const LABEL = "t3m.env";
export const LABEL_NAME = "t3m.name";
export const LABEL_OWNER = "t3m.owner";

export const containerName = (env: string) => `t3-env-${env}`;
export const backupContainerName = (id: string) => `t3m-backup-${id}`;
export const homeVolume = (env: string) => `t3env-${env}-home`;
export const tsVolume = (env: string) => `t3env-${env}-ts`;

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Most output exec collects. Environments are untrusted (people have root in
 * them and can replace any command we run), so a command can't make the
 * dashboard buffer without bound.
 */
export const MAX_EXEC_OUTPUT = 16 * 1024 * 1024;

/** Runs a command in a container and collects its output. */
export async function exec(
  containerId: string,
  cmd: string[],
  opts: { user?: string; env?: string[]; timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<ExecResult> {
  const container = docker.getContainer(containerId);
  const ex = await container.exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
    User: opts.user,
    Env: opts.env,
  });
  const stream = await ex.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  const err = new PassThrough();
  const chunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  const max = opts.maxOutputBytes ?? MAX_EXEC_OUTPUT;
  let size = 0;
  let tooLarge: (() => void) | undefined;
  const collect = (into: Buffer[]) => (c: Buffer) => {
    size += c.length;
    if (size > max) tooLarge?.();
    else into.push(c);
  };
  out.on("data", collect(chunks));
  err.on("data", collect(errChunks));
  docker.modem.demuxStream(stream, out, err);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stream.destroy();
      reject(new Error(`Command timed out: ${cmd.join(" ")}`));
    }, opts.timeoutMs ?? 30_000);
    tooLarge = () => {
      clearTimeout(timer);
      stream.destroy();
      reject(new Error(`Command output is over ${max} bytes: ${cmd.join(" ")}`));
    };
    stream.on("end", () => {
      clearTimeout(timer);
      resolve();
    });
    stream.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  const info = await ex.inspect();
  return {
    exitCode: info.ExitCode ?? -1,
    stdout: Buffer.concat(chunks).toString("utf8"),
    stderr: Buffer.concat(errChunks).toString("utf8"),
  };
}

/**
 * Runs a command in a container with stdin attached and returns its stdio as
 * one Duplex: what you write goes to the command's stdin, and you read its
 * stdout (stderr is dropped). With `socat - TCP:127.0.0.1:<port>` this is a
 * TCP connection to a port that only listens on the container's loopback.
 */
export async function openExecStream(
  containerId: string,
  cmd: string[],
  opts: { user?: string; env?: string[] } = {},
): Promise<Duplex> {
  const ex = await docker.getContainer(containerId).exec({
    Cmd: cmd,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    User: opts.user,
    Env: opts.env,
  });
  const stream = (await ex.start({ hijack: true, stdin: true })) as Duplex;
  const out = new PassThrough();
  docker.modem.demuxStream(stream, out, new PassThrough().resume());
  stream.on("end", () => out.end());
  return duplexOf(out, stream, () => stream.destroy());
}

/**
 * Joins a readable and a writable into a Duplex that Node's http client accepts
 * as its socket (`createConnection`). Ending the write side half-closes the
 * writable; destroying the Duplex calls `destroy`.
 */
export function duplexOf(readable: Readable, writable: Writable, destroy: () => void): Duplex {
  const d = new Duplex({
    read() {
      readable.resume();
    },
    write(chunk, encoding, cb) {
      writable.write(chunk, encoding, cb);
    },
    final(cb) {
      writable.end();
      cb();
    },
    destroy(err, cb) {
      readable.destroy();
      destroy();
      cb(err);
    },
  });
  readable.on("data", (c: Buffer) => {
    if (!d.push(c)) readable.pause();
  });
  readable.on("end", () => d.push(null));
  readable.on("error", (e) => d.destroy(e));
  writable.on("error", (e) => d.destroy(e));
  // http.ClientRequest may call these on its socket.
  const socketish = d as Duplex & Record<string, unknown>;
  for (const m of ["setNoDelay", "setKeepAlive", "setTimeout", "ref", "unref"]) socketish[m] = () => d;
  return d;
}

/** Writes files into a container (works before it starts). */
export interface TarFile {
  name: string;
  content?: string | Buffer;
  mode?: number;
  uid?: number;
  gid?: number;
  dir?: boolean;
}

export async function putFiles(containerId: string, dir: string, files: TarFile[] | Buffer): Promise<void> {
  await docker.getContainer(containerId).putArchive(Buffer.isBuffer(files) ? files : await packFiles(files), { path: dir });
}

/** Builds a tar archive; files default to root-owned 0600. */
export async function packFiles(files: TarFile[]): Promise<Buffer> {
  const pack = tar.pack();
  for (const f of files) {
    const owner = { uid: f.uid ?? 0, gid: f.gid ?? 0 };
    if (f.dir) pack.entry({ name: f.name, type: "directory", mode: f.mode ?? 0o755, ...owner });
    else pack.entry({ name: f.name, mode: f.mode ?? 0o600, ...owner }, f.content ?? "");
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const c of pack) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** Last lines of container logs as text. */
export async function logs(containerId: string, tail = 300): Promise<string> {
  const buf = (await docker.getContainer(containerId).logs({
    stdout: true,
    stderr: true,
    tail,
    timestamps: true,
    follow: false,
  })) as unknown as Buffer;
  return demuxBuffer(buf);
}

/** Decodes Docker's multiplexed log framing (8-byte headers) from a buffer. */
export function demuxBuffer(buf: Buffer): string {
  let out = "";
  let i = 0;
  while (i + 8 <= buf.length) {
    const type = buf[i];
    const size = buf.readUInt32BE(i + 4);
    if (type > 2 || i + 8 + size > buf.length) {
      return out + buf.subarray(i).toString("utf8"); // not multiplexed (TTY)
    }
    out += buf.subarray(i + 8, i + 8 + size).toString("utf8");
    i += 8 + size;
  }
  return out;
}

export async function ensureNetwork(name: string): Promise<void> {
  const nets = await docker.listNetworks({ filters: { name: [name] } });
  if (!nets.some((n) => n.Name === name)) {
    await docker.createNetwork({ Name: name, Driver: "bridge", Labels: { "t3m.network": "1" } });
  }
}

export async function imageExists(image: string): Promise<boolean> {
  try {
    await docker.getImage(image).inspect();
    return true;
  } catch {
    return false;
  }
}

export async function listEnvContainers() {
  const list = await docker.listContainers({ all: true, filters: { label: [`${LABEL}=1`] } });
  return list.filter((c) => !c.Names.includes(`/${backupContainerName(c.Id)}`));
}

export async function findEnvContainer(name: string, includeBackup = false) {
  const list = await docker.listContainers({
    all: true,
    filters: { label: [`${LABEL}=1`, `${LABEL_NAME}=${name}`] },
  });
  return list.find((c) => c.Names.includes(`/${containerName(name)}`))
    ?? list.find((c) => includeBackup || !c.Names.includes(`/${backupContainerName(c.Id)}`));
}

export async function createEnvContainer(input: {
  name: string;
  image: string;
  hostname: string;
  owner?: string;
  env: Record<string, string>;
  /** Memory, NanoCpus, PidsLimit… (resources.ts hostConfigFor). */
  limits?: Record<string, number>;
}) {
  for (const vol of [homeVolume(input.name), tsVolume(input.name)]) {
    await docker.createVolume({ Name: vol, Labels: { [LABEL]: "1", [LABEL_NAME]: input.name } });
  }
  await ensureNetwork(config.dockerNetwork);
  return docker.createContainer({
    name: containerName(input.name),
    Image: input.image,
    Hostname: input.hostname,
    Env: Object.entries(input.env).map(([k, v]) => `${k}=${v}`),
    Labels: {
      [LABEL]: "1",
      [LABEL_NAME]: input.name,
      ...(input.owner ? { [LABEL_OWNER]: input.owner } : {}),
    },
    HostConfig: {
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: config.dockerNetwork,
      Binds: [`${homeVolume(input.name)}:/home/dev`, `${tsVolume(input.name)}:/var/lib/tailscale`],
      Init: false,
      ...input.limits,
    },
  });
}

export async function removeEnvContainer(name: string, purgeVolumes: boolean): Promise<void> {
  const found = await findEnvContainer(name);
  if (found) {
    const c = docker.getContainer(found.Id);
    if (found.State === "running") await c.stop({ t: 10 }).catch(() => undefined);
    await c.remove({ force: true });
  }
  if (purgeVolumes) {
    for (const vol of [homeVolume(name), tsVolume(name)]) {
      try {
        await docker.getVolume(vol).remove();
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode !== 404) throw e;
      }
    }
  }
}

export const TOOLCHAINS_FILE = "/usr/local/share/t3m/toolchains.json";

/** Largest file readContainerFile reads (environments control what's there). */
export const MAX_CONTAINER_FILE = 4 * 1024 * 1024;

/**
 * Returns the content of the first regular file in a tar archive whose path is
 * `name` or ends in `/name`, or null when there is none. A matching file over
 * `maxBytes` throws instead of being buffered.
 */
export async function readTarEntry(archive: NodeJS.ReadableStream | Buffer, name: string, maxBytes = Infinity): Promise<string | null> {
  const extract = tar.extract();
  let found: string | null = null;
  extract.on("entry", (header, stream, next) => {
    const path = header.name.replace(/^(\.\/)+/, "");
    const match = found === null && header.type === "file" && (path === name || path.endsWith(`/${name}`));
    if (match && (header.size ?? 0) > maxBytes) {
      // The entry stream is destroyed with the archive's error too.
      stream.on("error", () => undefined);
      next(new Error(`${name} is larger than ${maxBytes} bytes`));
      return;
    }
    const chunks: Buffer[] = [];
    stream.on("data", (c: unknown) => {
      if (match) chunks.push(c as Buffer);
    });
    stream.once("error", next);
    stream.on("end", () => {
      if (match) found = Buffer.concat(chunks).toString("utf8");
      next();
    });
    stream.resume();
  });
  await pipeline(Buffer.isBuffer(archive) ? Readable.from([archive]) : archive, extract);
  return found;
}

/** Reads a small file from a container, running or stopped; null when it's missing (or too large). */
export async function readContainerFile(containerId: string, path: string, maxBytes = MAX_CONTAINER_FILE): Promise<string | null> {
  try {
    const archive = (await docker.getContainer(containerId).getArchive({ path })) as NodeJS.ReadableStream;
    return await readTarEntry(archive, path.split("/").pop()!, maxBytes);
  } catch {
    return null;
  }
}

export function parseToolchains(text: string | null): ImageToolchains | null {
  if (!text) return null;
  try {
    const j = JSON.parse(text) as ImageToolchains;
    if (!Array.isArray(j.languages)) return null;
    return {
      built: String(j.built ?? ""),
      toolchains: String(j.toolchains ?? ""),
      languages: j.languages
        .filter((l) => l && typeof l.name === "string" && Array.isArray(l.versions))
        .map((l) => ({ name: l.name, tools: String(l.tools ?? ""), default: String(l.default ?? l.versions[0] ?? ""), versions: l.versions.map(String) })),
      missing: Array.isArray(j.missing) ? j.missing.filter((m): m is string => typeof m === "string" && m !== "") : [],
    };
  } catch {
    return null;
  }
}

const toolchainsCache = new Map<string, ImageToolchains | null>();

/** Reads a file from an image without running it: a created (never started) container. */
async function readImageFile(image: string, path: string): Promise<string | null> {
  const c = await docker.createContainer({ Image: image, Entrypoint: ["/bin/true"], Cmd: [], NetworkDisabled: true, Labels: { "t3m.probe": "1" } });
  try {
    const archive = (await c.getArchive({ path })) as NodeJS.ReadableStream;
    return await readTarEntry(archive, path.split("/").pop()!);
  } catch {
    return null;
  } finally {
    await c.remove({ force: true }).catch(() => undefined);
  }
}

/** The environment image's id, build time and toolchain list (cached per image id). */
export async function imageInfo(image: string): Promise<ImageInfo> {
  let inspect;
  try {
    inspect = await docker.getImage(image).inspect();
  } catch {
    return { name: image, missing: true };
  }
  if (!toolchainsCache.has(inspect.Id)) {
    toolchainsCache.set(inspect.Id, parseToolchains(await readImageFile(image, TOOLCHAINS_FILE)));
  }
  return { name: image, id: inspect.Id, created: inspect.Created, toolchains: toolchainsCache.get(inspect.Id) ?? null };
}

export async function imageId(image: string): Promise<string | undefined> {
  return docker.getImage(image).inspect().then((i) => i.Id).catch(() => undefined);
}
