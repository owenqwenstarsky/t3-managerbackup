/**
 * Runs the ptero tools' logic against a real panel. Point it at a dedicated
 * test server: it writes, edits and deletes under /t3m-ci-<run>/, creates and
 * drops a database, and (with PTERO_LIVE_POWER=1) restarts the server.
 *
 *   PTERO_PANEL_URL=https://panel.example PTERO_API_KEY=ptlc_... PTERO_SERVER=1a2b3c4d npm run test:live
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pteroConfigSchema } from "../../src/modules/ptero/config.js";
import { PteroManager } from "../../src/modules/ptero/manager.js";
import { TransferService } from "../../src/transfers.js";

const key = process.env.PTERO_API_KEY;
const server = process.env.PTERO_SERVER ?? "";
const run = `t3m-ci-${Date.now().toString(36)}`;
const dir = `/${run}`;
const dbName = run.replace(/-/g, "_").slice(0, 40);

describe.skipIf(!key || !server)("live Pterodactyl contract", () => {
  let m: PteroManager;

  beforeAll(() => {
    const cfg = pteroConfigSchema.parse({
      panelUrl: process.env.PTERO_PANEL_URL,
      apiKey: key,
      servers: [{ id: server, name: "ci", mode: "full", readyPattern: process.env.PTERO_READY ?? "Done \\(" }],
    });
    m = new PteroManager(cfg, new TransferService({ publicUrl: () => "http://localhost" }).scope("ci", "ptero", () => true));
  });

  afterAll(async () => {
    await m.delete("ci", [dir], true).catch(() => undefined);
    await m.deleteDatabase("ci", dbName, true).catch(() => undefined);
  });

  it("reads status, console and logs", async () => {
    expect(await m.status("ci")).toMatchObject({ id: server });
    expect(await m.diagnose("ci", 20)).toContain("## ci");
    expect(await m.listFiles("ci", "/", undefined)).toContain("entr");
  });

  it("round-trips files", async () => {
    expect(await m.writeFile("ci", `${dir}/a.yml`, "a: 1\nb: 2\n", false)).toMatch(/Created/);
    expect(await m.editFile("ci", `${dir}/a.yml`, "b: 2", "b: 3", false)).toMatch(/1 replacement/);
    expect(await m.readFile("ci", `${dir}/a.yml`, {})).toContain("     2\tb: 3");
    expect(await m.copy("ci", `${dir}/a.yml`)).toMatch(/Copied/);
    expect(await m.rename("ci", [{ from: `${dir}/a.yml`, to: `${dir}/sub/b.yml` }])).toMatch(/Moved/);
    expect(await m.compress("ci", [`${dir}/sub`])).toMatch(/Created/);
    const data = Buffer.from("uploaded via wings\n");
    await m.ensureDir(server, `${dir}/up`);
    await m.client.wingsUpload(await m.client.uploadUrl(server), `${dir}/up`, "u.txt", (async function* () { yield data; })(), data.length);
    expect(await m.readFile("ci", `${dir}/up/u.txt`, {})).toContain("uploaded via wings");
    expect(await m.delete("ci", [`${dir}/sub`], true)).toMatch(/Deleted/);
  });

  it("creates and drops a database", async () => {
    const created = (await m.createDatabase("ci", dbName, "%")).created as Record<string, unknown>;
    expect(String(created.jdbcUrl)).toMatch(/^jdbc:mysql:\/\//);
    expect(await m.deleteDatabase("ci", dbName, true)).toMatch(/Deleted/);
  });

  it.skipIf(process.env.PTERO_LIVE_POWER !== "1")("restarts and waits for the ready line", async () => {
    const r = await m.power("ci", { signal: "restart", wait: true, timeoutSec: 300 });
    expect(r.isError).toBe(false);
  });
});
