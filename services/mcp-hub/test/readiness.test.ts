import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHub } from "../src/app.js";
import { createGitModule } from "../src/modules/git/index.js";
import { close, listen } from "./broker-helpers.js";

describe("readiness on agent and admin ports", () => {
  it("is live before state, ready after valid state and unready during shutdown", async () => {
    const hub = createHub({ managementKey: "secret", modules: [createGitModule()], log: () => {} });
    const servers = await Promise.all([listen((req, res) => void hub.agent(req, res)), listen((req, res) => void hub.admin(req, res))]);
    try {
      for (const { url } of servers) {
        expect((await fetch(`${url}/healthz`)).status).toBe(200);
        const ready = await fetch(`${url}/readyz`);
        expect(ready.status).toBe(503);
        expect(await ready.json()).toEqual({ ready: false, reasons: ["state has not been loaded or pushed"] });
      }
      hub.store.replace({ modules: {}, envs: [] });
      for (const { url } of servers) expect((await fetch(`${url}/readyz`)).status).toBe(200);
      hub.store.replace({ modules: { git: {} }, envs: [] });
      for (const { url } of servers) expect(await (await fetch(`${url}/readyz`)).json()).toMatchObject({ ready: false, reasons: ["invalid git config"] });
      await hub.close();
      for (const { url } of servers) expect(await (await fetch(`${url}/readyz`)).json()).toMatchObject({ ready: false, reasons: expect.arrayContaining(["shutting down"]) });
    } finally { for (const { server } of servers) await close(server); }
  });

  it("recognizes a valid persisted state even without an updatedAt timestamp", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "t3m-ready-"));
    await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ modules: {}, envs: [] }));
    const hub = createHub({ dataDir, managementKey: "secret", modules: [] });
    try { expect(hub.store.pushed).toBe(true); } finally { await hub.close(); await rm(dataDir, { recursive: true, force: true }); }
  });
});
