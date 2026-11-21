import { giteaGatewayUrl } from "../server/mcphub.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GITEA_SERVERS_FILE,
  GITEA_SYNC_SCRIPT,
  giteaTarFiles,
  normalizeGiteaUrl,
  parseGiteaSync,
  renderGiteaServers,
  type GiteaServer,
} from "../server/gitea.js";

describe("normalizeGiteaUrl", () => {
  it.each([
    ["gitea.example.com", "https://gitea.example.com"],
    ["  https://Gitea.Example.com/ ", "https://gitea.example.com"],
    ["https://gitea.example.com:443", "https://gitea.example.com"],
    ["http://10.0.0.5:3000", "http://10.0.0.5:3000"],
    ["http://10.0.0.5:80/", "http://10.0.0.5"],
    ["https://example.com/gitea/", "https://example.com/gitea"],
    ["https://example.com//gitea/./x", "https://example.com/gitea/x"],
    ["HTTPS://gitea.com", "https://gitea.com"],
    ["https://gitea.com/a/../b", "https://gitea.com/b"],
  ])("%s -> %s", (input, url) => {
    expect(normalizeGiteaUrl(input)).toEqual({ url });
  });
  it.each(["", "ssh://git@gitea.com/x.git", "git@gitea.com:owner/repo.git", "https://bob@gitea.com", "https://gitea.com/?x=1", "https://gitea.com/a%2fb"])(
    "rejects %j",
    (input) => {
      expect(normalizeGiteaUrl(input)).toHaveProperty("error");
    },
  );
});

describe("renderGiteaServers", () => {
  it("writes gateway URLs and only the environment token", () => {
    const servers = [{url:"https://z.example.com",token:"org2",updatedAt:0},{url:"http://10.0.0.5:3000",token:"org1",isDefault:true,updatedAt:0}];
    const urls = Object.fromEntries(servers.map((s)=>[s.url,giteaGatewayUrl(s.url)]));
    expect(renderGiteaServers(servers,"t3mh_env",urls)).toBe(`${urls[servers[1]!.url]}\tt3mh_env\tdefault\n${urls[servers[0]!.url]}\tt3mh_env\t-\n`);
    expect(renderGiteaServers(servers)).toBe("");
  });
  it("keeps the token file private to root and dev", () => {
    const f = giteaTarFiles({ giteaServers: [] }).find((x) => x.name === "etc/t3m-gitea/servers")!;
    expect(f.mode).toBe(0o640);
    expect(f.gid).toBe(1000);
  });
});

describe("parseGiteaSync", () => {
  it("reads results and masks tokens", () => {
    const out = parseGiteaSync(
      ["ok https://a.example.com", "fail http://10.0.0.5:3000 401 for token sekrit", "removed https://old.example.com", "warn no default", "junk"].join("\n"),
      ["sekrit"],
    );
    expect(out.checks).toEqual([
      { url: "https://a.example.com", ok: true },
      { url: "http://10.0.0.5:3000", ok: false, detail: "401 for token …" },
    ]);
    expect(out.warnings).toEqual(["no default"]);
    expect(out.skipped).toBeUndefined();
    expect(parseGiteaSync("skip gt isn't installed").skipped).toBe("gt isn't installed");
  });
});

describe("sync script with a fake gt", () => {
  // A stand-in gt that records each call and keeps "logins" in a file, so the
  // script's merging can be checked without a Gitea server.
  const dir = mkdtempSync(path.join(tmpdir(), "t3m-gitea-"));
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const serversFile = path.join(dir, "servers");
  const script = path.join(dir, "sync");
  const log = path.join(dir, "calls.log");
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(
    path.join(bin, "gt"),
    `#!/bin/sh
logins="$HOME/logins"
host=; prev=; yes=
for a in "$@"; do [ "$prev" = --host ] && host=$a; [ "$a" = --yes ] && yes=1; prev=$a; done
case "$1 $2" in
  "auth login")
    token=$(cat)
    echo "login $host $token" >> "${log}"
    case "$token" in bad*) echo "HTTP 401: invalid token $token" >&2; exit 4 ;; esac
    # Like the real gt: replacing a stored login needs --yes.
    if [ -z "$yes" ] && grep -qxF "$host" "$logins" 2>/dev/null; then
      echo "Error: confirmation required to replace the stored credential on $host; rerun with --yes" >&2; exit 1
    fi
    grep -vxF "$host" "$logins" 2>/dev/null > "$logins.new"; echo "$host" >> "$logins.new"; mv "$logins.new" "$logins" ;;
  "auth logout")
    echo "logout $host" >> "${log}"
    [ "$host" != "$FAIL_LOGOUT" ] || exit 5
    grep -vxF "$host" "$logins" > "$logins.new"; mv "$logins.new" "$logins" ;;
  "config set")
    echo "default $4" >> "${log}" ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(script, GITEA_SYNC_SCRIPT.replaceAll(GITEA_SERVERS_FILE, serversFile), { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: "", GITEA_CLI_CONFIG_DIR: "" };
  const run = (servers: GiteaServer[], failLogout = "", token = "t3mh_env") => {
    writeFileSync(serversFile, renderGiteaServers(servers, token, Object.fromEntries(servers.map((s)=>[s.url,giteaGatewayUrl(s.url)]))));
    writeFileSync(log, "");
    const out = execFileSync("sh", [script], { env: { ...env, FAIL_LOGOUT: failLogout }, encoding: "utf8" });
    return { out, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean), logins: readFileSync(path.join(home, "logins"), "utf8").trim().split("\n") };
  };

  it("logs out of old direct URLs, keeps personal logins and logs into the gateway", () => {
    const cfg = path.join(home,".config/gitea-cli"); mkdirSync(cfg,{recursive:true});
    writeFileSync(path.join(cfg,".t3m-managed"),"https://old.example.com\n");
    writeFileSync(path.join(home,"logins"),"https://old.example.com\nhttps://mine.example.com\n");
    const server = {url:"https://a.example.com",token:"org-secret",isDefault:true,updatedAt:0};
    const gateway = giteaGatewayUrl(server.url);
    const r = run([server]);
    expect(r.calls).toEqual(["logout https://old.example.com",`login ${gateway} t3mh_env`,`default ${gateway}`]);
    expect(r.logins.sort()).toEqual([gateway,"https://mine.example.com"].sort());
    expect(r.out).not.toContain("t3mh_env"); expect(r.out).not.toContain("org-secret");
    expect(parseGiteaSync(r.out).checks).toEqual([{url:gateway,ok:true}]);
  });
  it("logs out every previously managed gateway before replacing its token", () => {
    const server = {url:"https://a.example.com",token:"org-secret",updatedAt:0};
    const url = giteaGatewayUrl(server.url);
    expect(run([server],"","t3mh_new").calls).toEqual([`logout ${url}`,`login ${url} t3mh_new`]);
  });
  it("reports a failed login without echoing the environment token", () => {
    const server = {url:"https://a.example.com",token:"org-secret",updatedAt:0};
    const r = run([server],"","bad-token");
    expect(parseGiteaSync(r.out).checks).toEqual([{url:giteaGatewayUrl(server.url),ok:false,detail:"gt auth login failed (exit status 4)"}]);
    expect(r.out).not.toContain("bad-token");
  });
  it("retries failed logouts and clears the marker when the final server is removed", () => {
    const server = {url:"https://b.example.com",token:"org-secret",updatedAt:0};
    const url = giteaGatewayUrl(server.url);
    const marker = path.join(home,".config/gitea-cli/.t3m-managed");
    run([server]);
    const failed = run([],url);
    expect(failed.out).toContain(`warn couldn't log out of ${url}`);
    expect(readFileSync(marker,"utf8")).toBe(`${url}\n`);
    expect(run([]).out).toContain(`removed ${url}`);
    expect(readFileSync(marker,"utf8")).toBe("");
    expect(run([]).calls).toEqual([]);
  });
  it("does nothing and says why when gt isn't installed", () => {
    const out = execFileSync("sh", [script], { env: { ...env, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    expect(parseGiteaSync(out).skipped).toContain("gt isn't installed");
  });
});
