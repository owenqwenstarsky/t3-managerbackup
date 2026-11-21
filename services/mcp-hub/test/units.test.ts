import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { authenticate, checkSecret, hashToken } from "../src/auth.js";
import { ToolError } from "../src/errors.js";
import { pteroConfigSchema, type PteroConfig } from "../src/modules/ptero/config.js";
import { jdbcUrl, mysqlUrl } from "../src/modules/ptero/db.js";
import {
  applyEdit,
  decodeText,
  encodeText,
  globToRegExp,
  guardPath,
  isBinary,
  levelName,
  normalizePath,
  selectLines,
  splitPath,
  syntaxWarning,
  worldNames,
} from "../src/modules/ptero/files.js";
import { describeError, HttpPanelClient, PanelError, redact, withRetry } from "../src/modules/ptero/panel.js";
import { resolve } from "../src/modules/ptero/scope.js";
import { linesOf, PteroManager } from "../src/modules/ptero/manager.js";
import { stripAnsi, truncateMiddle } from "../src/output.js";
import { StateStore } from "../src/state.js";
import { TransferService } from "../src/transfers.js";

const cfg: PteroConfig = pteroConfigSchema.parse({
  panelUrl: "https://panel.example/",
  apiKey: "ptlc_x",
  servers: [
    { id: "1a2b3c4d", uuid: "1a2b3c4d-1111-2222-3333-444455556666", name: "Lobby", mode: "full" },
    { id: "9f8e7d6c", name: "Survival", mode: "read-only" },
  ],
});

describe("paths", () => {
  it("normalizes and refuses ..", () => {
    expect(normalizePath("plugins//Essentials/./config.yml")).toBe("/plugins/Essentials/config.yml");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("\\logs\\latest.log")).toBe("/logs/latest.log");
    expect(() => normalizePath("/plugins/../../etc/passwd")).toThrow(ToolError);
    expect(() => normalizePath("/a\u0000b")).toThrow(ToolError);
    expect(splitPath("/plugins/x.jar")).toEqual({ dir: "/plugins", name: "x.jar" });
    expect(splitPath("/server.properties")).toEqual({ dir: "/", name: "server.properties" });
  });
});

describe("text", () => {
  it("detects binary", () => {
    expect(isBinary(new TextEncoder().encode("hello: world\n"))).toBe(false);
    expect(isBinary(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]))).toBe(true);
    expect(isBinary(new Uint8Array([0xc3, 0x28]))).toBe(true);
  });

  it("keeps BOM and CRLF", () => {
    const buf = new TextEncoder().encode("\ufeffa: 1\r\nb: 2\r\n");
    const d = decodeText(buf);
    expect(d).toMatchObject({ bom: true, crlf: true, text: "a: 1\r\nb: 2\r\n" });
    const r = applyEdit(d.text, "a: 1\nb: 2", "a: 3\nb: 4", false, d.crlf);
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(encodeText({ ...d, text: r.text }))).toBe("\ufeffa: 3\r\nb: 4\r\n");
  });
});

describe("selectLines", () => {
  const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}${i % 10 === 4 ? " ERROR boom" : ""}`).join("\n");

  it("pages with offset/limit", () => {
    const s = selectLines(text, { offset: 10, limit: 3 });
    expect(s.result()).toEqual(["    10\tline 10", "    11\tline 11", "    12\tline 12"]);
    expect(s.total).toBe(50);
    expect(s.range()).toEqual([10, 12]);
  });

  it("tails", () => {
    const s = selectLines(text, { tail: 2 });
    expect(s.result()).toEqual(["    49\tline 49", "    50\tline 50"]);
  });

  it("greps with context and separators", () => {
    const s = selectLines(text, { grep: /error/i, context: 1 });
    const out = s.result();
    expect(s.matches).toBe(5);
    expect(out.slice(0, 4)).toEqual(["     4\tline 4", "     5\tline 5 ERROR boom", "     6\tline 6", "--"]);
  });

  it("greps within a tail", () => {
    const s = selectLines(text, { tail: 10, grep: /error/i });
    expect(s.result()).toEqual(["    45\tline 45 ERROR boom"]);
  });

  it("cuts long output", () => {
    const big = Array.from({ length: 3000 }, () => "x".repeat(100)).join("\n");
    const s = selectLines(big, { limit: 3000 });
    expect(s.truncated).toBe(true);
    expect(s.result().join("\n").length).toBeLessThanOrEqual(100 * 1024);
  });
});

describe("applyEdit", () => {
  const yml = "settings:\n  debug: false\n  motd: hi\nother:\n  debug: false\n";

  it("replaces a unique string", () => {
    const r = applyEdit(yml, "  motd: hi", "  motd: hello", false, false);
    expect(r.text).toContain("motd: hello");
    expect(r).toMatchObject({ count: 1, lines: [3] });
  });

  it("refuses ambiguous matches with line numbers", () => {
    expect(() => applyEdit(yml, "debug: false", "debug: true", false, false)).toThrow(/2 times \(lines 2, 5\)/);
    const r = applyEdit(yml, "debug: false", "debug: true", true, false);
    expect(r).toMatchObject({ count: 2, lines: [2, 5] });
  });

  it("explains misses, empty and no-op edits", () => {
    expect(() => applyEdit(yml, "", "x", false, false)).toThrow(/ptero_write_file/);
    expect(() => applyEdit(yml, "a", "a", false, false)).toThrow(/same/);
    expect(() => applyEdit(yml, "nope", "x", false, false)).toThrow(/wasn't found/);
    expect(() => applyEdit(yml, "  debug: false\n\tmotd: hi", "x", false, false)).toThrow(/line 2.*whitespace/);
  });

  it("numbers multi-line replacements and handles replace_all on big texts quickly", () => {
    const r = applyEdit("a\nX\nb\nX\nc\nX\n", "X", "1\n2", true, false);
    expect(r).toMatchObject({ count: 3, lines: [2, 5, 8] });
    expect(r.text).toBe("a\n1\n2\nb\n1\n2\nc\n1\n2\n");
    const crlf = applyEdit("a\r\nX\r\nX\r\n", "X\n", "Y\nZ\n", true, true);
    expect(crlf).toMatchObject({ count: 2, lines: [2, 4], text: "a\r\nY\r\nZ\r\nY\r\nZ\r\n" });
    const big = "x\n".repeat(500_000);
    const started = Date.now();
    const many = applyEdit(big, "x", "y", true, false);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(many.count).toBe(500_000);
    expect(many.lines[499_999]).toBe(500_000);
  });

  it("refuses edits whose result would be huge", () => {
    expect(() => applyEdit("a".repeat(10_000), "a", "b".repeat(10_000), true, false)).toThrow(/limited to/);
  });

  it("warns about broken JSON and tabs in YAML", () => {
    expect(syntaxWarning("/a.json", "{")).toMatch(/JSON/);
    expect(syntaxWarning("/a.json", "{}")).toBeUndefined();
    expect(syntaxWarning("/a.yml", "a:\n\tb: 1")).toMatch(/Line 2.*tab/);
  });
});

describe("world guard", () => {
  const props = "motd=hi\nlevel-name=bloxworld\n";
  const names = worldNames(props);
  const noWorld = async () => false;

  it("reads level-name", () => {
    expect(levelName(props)).toBe("bloxworld");
    expect(levelName(undefined)).toBe("world");
    expect([...names]).toEqual(expect.arrayContaining(["bloxworld", "bloxworld_nether", "bloxworld_the_end", "world"]));
  });

  it("refuses root, world folders and markers", async () => {
    await expect(guardPath("/", names, noWorld)).rejects.toThrow(/root/);
    await expect(guardPath("/bloxworld", names, noWorld)).rejects.toThrow(/world folder/);
    await expect(guardPath("/World_Nether", names, noWorld)).rejects.toThrow(/world folder/);
    await expect(guardPath("/backup/level.dat", names, noWorld)).rejects.toThrow(/world data/);
    await expect(guardPath("/old-maps/arena", names, async (p) => p === "/old-maps/arena")).rejects.toThrow(/holds a world/);
    await expect(guardPath("/plugins/Old.jar", names, noWorld)).resolves.toBeUndefined();
    await expect(guardPath("/bloxworld/datapacks/x.zip", names, noWorld)).resolves.toBeUndefined();
  });
});

describe("db urls", () => {
  it("encodes every part", () => {
    const db = { id: "a", name: "s1_lp", username: "u1@x", password: "p@ss:w/rd#?", host: "db.example", port: 3306, connectionsFrom: "%", maxConnections: 0 };
    expect(mysqlUrl(db)).toBe("mysql://u1%40x:p%40ss%3Aw%2Frd%23%3F@db.example:3306/s1_lp");
    expect(jdbcUrl(db)).toBe("jdbc:mysql://db.example:3306/s1_lp?user=u1%40x&password=p%40ss%3Aw%2Frd%23%3F");
  });
});

describe("config and scope", () => {
  it("normalizes the panel URL and rejects bad entries", () => {
    expect(cfg.panelUrl).toBe("https://panel.example");
    expect(pteroConfigSchema.parse({ panelUrl: "https://p.example/api/client", apiKey: "k", servers: [] }).panelUrl).toBe("https://p.example");
    expect(pteroConfigSchema.safeParse({ panelUrl: "https://p", apiKey: "k", servers: [{ id: "../x", name: "a", mode: "full" }] }).success).toBe(false);
    expect(pteroConfigSchema.safeParse({ panelUrl: "https://p", apiKey: "k", servers: [{ id: "1a2b3c4d", name: "a", mode: "full", readyPattern: "(" }] }).success).toBe(false);
    expect(pteroConfigSchema.safeParse({ panelUrl: "ftp://p", apiKey: "k", servers: [] }).success).toBe(false);
  });

  it("resolves by id, uuid, prefix and name", () => {
    expect(resolve(cfg, "1a2b3c4d", "full").name).toBe("Lobby");
    expect(resolve(cfg, "1A2B3C4D-1111-2222-3333-444455556666", "read").name).toBe("Lobby");
    expect(resolve(cfg, "lobby", "read").id).toBe("1a2b3c4d");
    expect(resolve(cfg, "Survival", "read").id).toBe("9f8e7d6c");
  });

  it("hides unlisted servers and protects read-only ones", () => {
    expect(() => resolve(cfg, "deadbeef", "read")).toThrow(/No server "deadbeef".*Lobby \(1a2b3c4d, full\)/);
    expect(() => resolve(cfg, "Survival", "full")).toThrow(/read-only/);
  });
});

describe("errors and retry", () => {
  it("maps statuses to actionable text and redacts keys", () => {
    expect(describeError(new PanelError(401, ""))).toMatch(/Settings → Pterodactyl/);
    expect(describeError(new PanelError(403, "", { permission: "file.delete" }))).toMatch(/"file.delete"/);
    expect(describeError(new PanelError(429, ""))).toMatch(/shared/);
    expect(describeError(new PanelError(502, "Server must be online"))).toMatch(/Wings.*Server must be online/);
    expect(describeError(new PanelError(0, "ECONNREFUSED"))).toMatch(/Couldn't reach/);
    expect(describeError(new Error("bad ptlc_abcdefghijklmnop key"))).not.toMatch(/abcdefghij/);
    expect(redact("ptla_1234567890")).toBe("ptla_…");
  });

  it("keeps agent advice out of the dashboard's text", () => {
    const down = new PanelError(0, "Request was cancelled.", { what: "account" });
    expect(describeError(down)).toMatch(/tell the user rather than retrying/i);
    expect(describeError(down, "admin")).not.toMatch(/tell the user|retrying/i);
    expect(describeError(down, "admin")).not.toMatch(/\.\./);
    for (const status of [401, 403, 404, 409, 429, 418]) {
      expect(describeError(new PanelError(status, "x", { permission: "file.read" }), "admin")).not.toMatch(/tell the user|ask the user|ptero_|tools in tight loops/i);
    }
  });

  it("surfaces the real cause behind undici's wrapper errors", async () => {
    const proxyFail = () => {
      const inner = Object.assign(new Error("Proxy response (502) !== 200 when HTTP Tunneling"), { code: "UND_ERR_ABORTED" });
      const cancelled = Object.assign(new Error("Request was cancelled."), { cause: inner });
      return Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: cancelled }));
    };
    const client = new HttpPanelClient("https://panel.example", "ptlc_test", { fetch: proxyFail as typeof fetch, sleep: async () => {} });
    const err = await client.account().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PanelError);
    expect((err as PanelError).message).toMatch(/Tailscale proxy couldn't connect \(HTTP 502\)/);

    const refused = () => {
      const inner = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:443"), { code: "ECONNREFUSED" });
      return Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Request was cancelled."), { cause: inner }) }));
    };
    const c2 = new HttpPanelClient("https://panel.example", "ptlc_test", { fetch: refused as typeof fetch, sleep: async () => {} });
    const e2 = (await c2.account().catch((e: unknown) => e)) as PanelError;
    expect(e2.message).toBe("connect ECONNREFUSED 10.0.0.5:443");
    expect(e2.opts.refused).toBe(true);
  });

  it("retries idempotent calls on 5xx and anything on 429, never POSTs on 5xx", async () => {
    const sleep = async () => {};
    let n = 0;
    await expect(withRetry(async () => (++n < 3 ? Promise.reject(new PanelError(503, "")) : "ok"), { idempotent: true, sleep })).resolves.toBe("ok");
    n = 0;
    await expect(withRetry(async () => (++n < 2 ? Promise.reject(new PanelError(429, "", { retryAfterMs: 1 })) : "ok"), { idempotent: false, sleep })).resolves.toBe("ok");
    n = 0;
    await expect(withRetry(async () => (++n, Promise.reject(new PanelError(502, ""))), { idempotent: false, sleep })).rejects.toThrow();
    expect(n).toBe(1);
    n = 0;
    await expect(withRetry(async () => (++n, Promise.reject(new PanelError(404, ""))), { idempotent: true, sleep })).rejects.toThrow();
    expect(n).toBe(1);
  });
});

describe("streamed log reads", () => {
  it("returns a download-stream failure to the caller even with gzip decoding", async () => {
    const client = new HttpPanelClient(cfg.panelUrl, cfg.apiKey, {
      fetch: async (url) => new Response(JSON.stringify(
        String(url).includes("/files/list")
          ? { data: [{ attributes: { name: "test.log.gz", size: 100, is_file: true } }] }
          : { attributes: { url: "https://wings.example/download" } },
      )),
    });
    client.wingsDownload = async () => ({
      body: new ReadableStream({ start: (controller) => controller.error(new Error("download interrupted")) }),
    });
    const transfers = new TransferService({ publicUrl: () => "http://localhost" });
    const m = new PteroManager(cfg, transfers.scope("alice", "ptero", () => true), { clientFor: () => client });
    await expect(m.readFile("Lobby", "/test.log.gz", { tail: 2 })).rejects.toThrow("download interrupted");
  });
});

describe("globToRegExp", () => {
  it("matches names case-insensitively and in linear time", () => {
    expect(globToRegExp("*.JAR").test("EssentialsX.jar")).toBe(true);
    expect(globToRegExp("log?.txt").test("log1.txt")).toBe(true);
    expect(globToRegExp("a.b").test("axb")).toBe(false);
    const started = Date.now();
    expect(globToRegExp(`${"*a".repeat(30)}b`).test("a".repeat(5000))).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("linesOf", () => {
  async function collect(chunks: string[], maxBytes = 1 << 30, maxLine = 10): Promise<string[]> {
    async function* src() {
      for (const c of chunks) yield new TextEncoder().encode(c);
    }
    const out: string[] = [];
    for await (const l of linesOf(src(), maxBytes, maxLine)) out.push(l);
    return out;
  }

  it("splits CRLF and LF across chunks", async () => {
    expect(await collect(["a\r", "\nb\nc"])).toEqual(["a", "b", "c"]);
  });

  it("cuts lines longer than the cap instead of buffering them", async () => {
    expect(await collect(["0123456789abc", "defgh", "ij\nnext\n", "z".repeat(50)])).toEqual(["0123456789", "next", "zzzzzzzzzz"]);
  });
});

describe("output", () => {
  it("truncates and strips ANSI", () => {
    expect(truncateMiddle("a".repeat(100), 40)).toContain("bytes omitted");
    expect(stripAnsi("\u001b[33mYellow\u001b[0m text\u0007")).toBe("Yellow text");
  });
});

describe("auth and state", () => {
  const token = "tok-123";
  const state = { modules: {}, envs: [{ name: "alice", tokenHash: hashToken(token), modules: ["ptero"] }] };

  it("finds the environment for a bearer token", () => {
    expect(authenticate(state, `Bearer ${token}`)?.name).toBe("alice");
    expect(authenticate(state, "Bearer nope")).toBeUndefined();
    expect(authenticate(state, undefined)).toBeUndefined();
    expect(checkSecret("s3cret", "Bearer s3cret")).toBe(true);
    expect(checkSecret("s3cret", "Bearer s3cre")).toBe(false);
    expect(checkSecret("", "Bearer ")).toBe(false);
  });

  it("persists state 0600 and survives a broken file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-"));
    const store = new StateStore(dir);
    store.replace(state);
    const file = path.join(dir, "state.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).envs[0].name).toBe("alice");
    expect(new StateStore(dir).load().envs).toHaveLength(1);
    writeFileSync(file, JSON.stringify({ ...state, envs: [state.envs[0], state.envs[0]] }));
    expect(new StateStore(dir).load().envs).toHaveLength(0);
    writeFileSync(file, "fake-secret-from-malformed-file");
    const errors: string[] = [];
    expect(new StateStore(dir).load((error) => errors.push(error)).envs).toHaveLength(0);
    expect(errors).toEqual(["ignoring unreadable state file (invalid state)"]);
    expect(() => store.replace({ modules: {}, envs: [state.envs[0] as never, state.envs[0] as never] })).toThrow(/twice/);
  });
});

describe("compileLinear", () => {
  it("matches case-insensitively, keeping escape classes", async () => {
    const { compileLinear } = await import("../src/modules/ptero/regex.js");
    const m = compileLinear("\\bWARN(ING)?\\b.*\\d+ ms", "grep")!;
    expect(m.test("[12:00] warning took 30 ms")).toBe(true);
    expect(m.test("[12:00] WARN took 30 ms")).toBe(true);
    expect(m.test("[12:00] WARNED took 30 ms")).toBe(false);
    expect(compileLinear("\\D+", "grep")!.test("AB")).toBe(true);
    expect(compileLinear("\\D+", "grep")!.test("12")).toBe(false);
  });

  it("runs catastrophic patterns in linear time", async () => {
    const { compileLinear } = await import("../src/modules/ptero/regex.js");
    const m = compileLinear("(a+)+$", "grep")!;
    const started = Date.now();
    expect(m.test(`${"a".repeat(50_000)}!`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("rejects lookahead, backreferences and invalid syntax", async () => {
    const { compileLinear } = await import("../src/modules/ptero/regex.js");
    expect(() => compileLinear("(?=x)", "grep")).toThrow(ToolError);
    expect(() => compileLinear("(a)\\1", "grep")).toThrow(/lookahead or backreferences/);
    expect(() => compileLinear("(", "grep")).toThrow(/isn't a valid regular expression/);
  });
});

describe("holdsWorld", () => {
  const tree: Record<string, { name: string; isFile: boolean; isSymlink: boolean }[]> = {
    "/maps": [{ name: "arenas", isFile: false, isSymlink: false }, { name: "readme.txt", isFile: true, isSymlink: false }],
    "/maps/arenas": [{ name: "duel", isFile: false, isSymlink: false }, { name: "link", isFile: false, isSymlink: true }],
    "/maps/arenas/duel": [{ name: "level.dat", isFile: true, isSymlink: false }],
    "/plugins": [{ name: "Foo", isFile: false, isSymlink: false }],
    "/plugins/Foo": [{ name: "config.yml", isFile: true, isSymlink: false }],
  };
  const list = async (p: string) => tree[p] ?? [];

  it("finds a world nested below the selected folder", async () => {
    const { holdsWorld } = await import("../src/modules/ptero/files.js");
    await expect(holdsWorld("/maps", list)).resolves.toBe(true);
    await expect(holdsWorld("/plugins", list)).resolves.toBe(false);
  });

  it("refuses trees too large to check", async () => {
    const { holdsWorld, WORLD_SCAN_MAX_DIRS } = await import("../src/modules/ptero/files.js");
    const wide = async (p: string) => (p === "/big" ? Array.from({ length: WORLD_SCAN_MAX_DIRS + 1 }, (_, i) => ({ name: `d${i}`, isFile: false, isSymlink: false })) : []);
    await expect(holdsWorld("/big", wide)).rejects.toThrow(/too many sub-folders/);
  });
});

describe("applyPteroScope", async () => {
  const { applyPteroScope } = await import("../src/modules/ptero/config.js");
  const cfg = {
    panelUrl: "https://panel.example",
    apiKey: "k",
    servers: [
      { id: "aaaaaaaa", name: "Prod", mode: "full" as const },
      { id: "bbbbbbbb", name: "Dev", mode: "read-only" as const },
    ],
  };
  it("keeps the admin's list without a scope", () => {
    expect(applyPteroScope(cfg, undefined)).toBe(cfg);
  });
  it("applies a base mode and per-server overrides, which may grant more than the base", () => {
    const out = applyPteroScope(cfg, { base: "read-only", servers: { bbbbbbbb: "full" } });
    expect(out.servers.map((s) => [s.name, s.mode])).toEqual([
      ["Prod", "read-only"],
      ["Dev", "full"],
    ]);
    expect(applyPteroScope(cfg, { base: "hidden", servers: { bbbbbbbb: "read-only" } }).servers.map((s) => s.name)).toEqual(["Dev"]);
    expect(applyPteroScope(cfg, { servers: { aaaaaaaa: "hidden" } }).servers.map((s) => [s.name, s.mode])).toEqual([["Dev", "read-only"]]);
  });
  it("rejects scopes it doesn't understand", () => {
    expect(() => applyPteroScope(cfg, { base: "all" })).toThrow();
    expect(() => applyPteroScope(cfg, { servers: { nothex: "full" } })).toThrow();
    expect(() => applyPteroScope(cfg, { extra: 1 })).toThrow();
  });
});
