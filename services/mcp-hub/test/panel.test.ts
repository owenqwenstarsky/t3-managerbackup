import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConsoleSession } from "../src/modules/ptero/console.js";
import { HttpPanelClient, PanelError } from "../src/modules/ptero/panel.js";
import { FakePanel, KEY } from "./fake-panel.js";

let panel: FakePanel;
let client: HttpPanelClient;
const sleep = async () => {};

beforeAll(async () => {
  panel = new FakePanel();
  await panel.start();
  panel.addServer({ id: "1a2b3c4d", name: "Lobby" });
  client = new HttpPanelClient(panel.url, KEY, { sleep });
});
afterAll(() => panel.stop());
beforeEach(() => {
  panel.requests.length = 0;
  panel.failures.clear();
});

describe("HttpPanelClient", () => {
  it("authenticates every panel call with the key and never sends it to Wings", async () => {
    panel.setFile("1a2b3c4d", "/logs/latest.log", "hello");
    await client.account();
    const url = await client.downloadUrl("1a2b3c4d", "/logs/latest.log");
    const dl = await client.wingsDownload(url);
    expect(await new Response(dl.body).text()).toBe("hello");
    const panelCalls = panel.requests.filter((r) => r.path.startsWith("/api/client"));
    expect(panelCalls.every((r) => r.headers.authorization === `Bearer ${KEY}`)).toBe(true);
    const wingsCalls = panel.requests.filter((r) => r.path.startsWith("/wings"));
    expect(wingsCalls.length).toBe(1);
    expect(wingsCalls.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("normalizes servers, resources and databases", async () => {
    const s = await client.server("1a2b3c4d");
    expect(s).toMatchObject({ id: "1a2b3c4d", name: "Lobby", isOwner: true, permissions: ["*"], allocation: { alias: "play.example", port: 25565 }, databaseLimit: 2 });
    const r = await client.resources("1a2b3c4d");
    expect(r).toMatchObject({ state: "running", cpuAbsolute: 42.5, memoryBytes: 1024 ** 3 });
    const db = await client.createDatabase("1a2b3c4d", "lp", "%");
    expect(db).toMatchObject({ name: "s1_lp", host: "db.example", port: 3306, password: "p@ss:w/rd#1" });
    expect(panel.calls("POST", "/databases")[0]?.body).toBe(JSON.stringify({ database: "lp", remote: "%" }));
    const listed = await client.databases("1a2b3c4d", false);
    expect(listed[0]?.password).toBeUndefined();
    expect(panel.calls("GET", "/databases")[0]?.query.include).toBeUndefined();
    expect((await client.databases("1a2b3c4d", true))[0]?.password).toBe("p@ss:w/rd#1");
  });

  it("reports download length only when it describes the returned bytes", async () => {
    for (const encoding of ["identity", "gzip"]) {
      const c = new HttpPanelClient(panel.url, KEY, {
        fetch: async () => new Response("decoded content", {
          headers: { "Content-Length": "15", "Content-Encoding": encoding },
        }),
      });
      const result = await c.wingsDownload("https://wings.example/download");
      expect(result.size).toBe(encoding === "identity" ? 15 : undefined);
      expect(await new Response(result.body).text()).toBe("decoded content");
    }
  });

  it("writes raw bodies and sends JSON elsewhere", async () => {
    await client.writeFile("1a2b3c4d", "/a.txt", "raw text\n");
    const w = panel.calls("POST", "/files/write")[0];
    expect(w?.query.file).toBe("/a.txt");
    expect(w?.body).toBe("raw text\n");
    expect(w?.headers["content-type"]).toBe("text/plain");
    await client.deleteFiles("1a2b3c4d", "/", ["a.txt"]);
    expect(panel.calls("POST", "/files/delete")[0]?.headers["content-type"]).toBe("application/json");
  });

  it("streams multipart uploads with the exact length", async () => {
    const url = await client.uploadUrl("1a2b3c4d");
    const data = Buffer.from("jar bytes \u0000\u0001\u0002");
    async function* body() {
      yield data.subarray(0, 5);
      yield data.subarray(5);
    }
    await client.wingsUpload(url, "/plugins", "Test.jar", body(), data.length);
    expect(Buffer.from(panel.srv("1a2b3c4d").files.get("/plugins/Test.jar") as Uint8Array)).toEqual(data);
    await expect(client.wingsUpload(url, "/plugins", "Short.jar", body(), data.length + 5)).rejects.toThrow();
  });

  it("retries GETs on 5xx and 429, but not POST commands on 5xx", async () => {
    panel.failures.set("GET /api/client/servers/1a2b3c4d/resources", [503, 429]);
    await expect(client.resources("1a2b3c4d")).resolves.toMatchObject({ state: "running" });
    expect(panel.calls("GET", "/resources")).toHaveLength(3);

    panel.failures.set("POST /api/client/servers/1a2b3c4d/command", [502]);
    await expect(client.command("1a2b3c4d", "list")).rejects.toMatchObject({ status: 502 });
    expect(panel.calls("POST", "/command")).toHaveLength(1);
  });

  it("maps errors with the needed permission", async () => {
    panel.failures.set("POST /api/client/servers/1a2b3c4d/files/delete", [403]);
    const e = (await client.deleteFiles("1a2b3c4d", "/", ["x"]).catch((x) => x)) as PanelError;
    expect(e).toBeInstanceOf(PanelError);
    expect(e.status).toBe(403);
    expect(e.opts.permission).toBe("file.delete");
    await expect(new HttpPanelClient(panel.url, "ptlc_wrong", { sleep }).account()).rejects.toMatchObject({ status: 401 });
    await expect(new HttpPanelClient("http://127.0.0.1:1", KEY, { sleep }).account()).rejects.toMatchObject({ status: 0 });
  });

  it("probes Wings reachability", async () => {
    const ws = await client.websocket("1a2b3c4d");
    expect((await client.wingsProbe(ws.socket)).reachable).toBe(true);
    expect((await client.wingsProbe("wss://127.0.0.1:1/api/servers/x/ws")).reachable).toBe(false);
  });

  it("has no endpoints outside the allowed set", () => {
    const src = readFileSync(new URL("../src/modules/ptero/panel.ts", import.meta.url), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const routes = [...code.matchAll(/this\.req\(\s*"([A-Z]+)",\s*`?"?([^`",]*)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(routes.length).toBeGreaterThan(20);
    for (const r of routes) {
      expect(r).not.toMatch(/reinstall|backups|users|schedules|allocations|settings|application|suspend|rename-server|docker-image/i);
    }
    expect(code).not.toMatch(/\/api\/application/);
  });
});

describe("ConsoleSession", () => {
  it("sends the panel URL as Origin, authenticates, and returns history", async () => {
    const s = await ConsoleSession.open(client, "1a2b3c4d", { origin: panel.url });
    try {
      expect(panel.origins.at(-1)).toBe(panel.url);
      expect(s.state).toBe("running");
      const lines = await s.history(100, 2000);
      expect(lines.at(-1)).toMatch(/Done \(/);
    } finally {
      s.close();
    }
  });

  it("fails clearly when the node refuses the origin", async () => {
    await expect(ConsoleSession.open(client, "1a2b3c4d", { origin: "https://evil.example", authTimeoutMs: 2000 })).rejects.toThrow(/console/);
  });

  it("refreshes the token when it's expiring", async () => {
    panel.expireTokens = true;
    const before = panel.wsTokens;
    const s = await ConsoleSession.open(client, "1a2b3c4d", { origin: panel.url });
    try {
      await s.waitUntil(() => panel.wsTokens >= before + 2, 2000);
      expect(panel.wsTokens).toBe(before + 2);
      expect(s.closed).toBe(false);
    } finally {
      s.close();
      panel.expireTokens = false;
    }
  });

  it("strips ANSI from live output", async () => {
    const s = await ConsoleSession.open(client, "1a2b3c4d", { origin: panel.url });
    try {
      const from = s.cursor;
      s.sendCommand("list");
      const r = await s.waitUntil(() => s.linesSince(from).some((l) => l.includes("players online")), 2000);
      expect(r.met).toBe(true);
      expect(s.linesSince(from).join("\n")).not.toContain("\u001b");
    } finally {
      s.close();
    }
  });
});
