import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_GIT_AUTHOR,
  GIT_CREDENTIALS_FILE,
  GIT_HUB_CONFIG_FILE,
  GIT_CHECK_SCRIPT,
  GIT_CREDENTIAL_HELPER,
  gitCheckInput,
  parseGitCheck,
  GIT_HELPER_FILE,
  defaultGitUsername,
  fillTemplate,
  gitAuthorFor,
  normalizeGitHost,
  renderGitConfig,
  renderGitCredentials,
  validateGitToken,
} from "../server/git.js";

describe("normalizeGitHost", () => {
  it.each([
    ["github.com", "github.com"],
    ["  GitHub.com/ ", "github.com"],
    ["https://github.com/org/repo.git", "github.com"],
    ["https://user@gitlab.example.com:8443/group", "gitlab.example.com:8443"],
    ["https://git.example.com:443/", "git.example.com"],
    ["gitea", "gitea"],
    ["token@git.example.com/x", "git.example.com"],
  ])("%s → %s", (input, host) => {
    expect(normalizeGitHost(input)).toMatchObject({ host });
  });
  it("remembers the scheme and drops its default port", () => {
    expect(normalizeGitHost("http://10.77.0.11:3000/owner/bloxblast.git")).toEqual({ host: "10.77.0.11:3000", scheme: "http" });
    expect(normalizeGitHost("http://git.lan:80/x")).toEqual({ host: "git.lan", scheme: "http" });
    expect(normalizeGitHost("https://git.lan:443/x")).toEqual({ host: "git.lan", scheme: "https" });
    expect(normalizeGitHost("git.lan:3000")).toEqual({ host: "git.lan:3000" });
  });
  it.each(["", "git@github.com:org/repo.git", "ssh://git@github.com/x", "exa mple.com", "-bad.com", "host:99999"])(
    "rejects %j",
    (input) => {
      expect(normalizeGitHost(input)).toHaveProperty("error");
    },
  );
});

describe("git credentials", () => {
  it("picks the username each host documents", () => {
    expect(defaultGitUsername("github.com")).toBe("x-access-token");
    expect(defaultGitUsername("gitlab.com")).toBe("oauth2");
    expect(defaultGitUsername("gitlab.example.com:8443")).toBe("oauth2");
    expect(defaultGitUsername("bitbucket.org")).toBe("x-token-auth");
    expect(defaultGitUsername("git.example.com")).toBe("git");
  });
  it("validates tokens", () => {
    expect(validateGitToken("ghp_abc")).toBeNull();
    expect(validateGitToken("")).not.toBeNull();
    expect(validateGitToken("a b")).not.toBeNull();
    expect(validateGitToken("a\nb")).not.toBeNull();
  });
  it("overwrites upstream credentials with an empty tombstone", () => {
    expect(renderGitCredentials([{host:"github.com", token:"org-secret", updatedAt:0}])).toBe("");
  });
});

describe("git author", () => {
  const vars = { env: "alice", owner: "Alice Smith", hostname: "t3-alice" };
  it("fills templates", () => {
    expect(fillTemplate("{owner} via {env} ({hostname})", vars)).toBe("Alice Smith via alice (t3-alice)");
    expect(fillTemplate("{owner}", { env: "bob", hostname: "t3-bob" })).toBe("bob");
    expect(fillTemplate("a\nb", vars)).toBe("ab");
  });
  it("uses the defaults", () => {
    expect(gitAuthorFor(DEFAULT_GIT_AUTHOR, vars)).toEqual({ name: "alice (T3)", email: "alice@t3.invalid" });
    expect(gitAuthorFor({ ...DEFAULT_GIT_AUTHOR, enabled: false }, vars)).toBeNull();
  });
  it("quotes values in gitconfig", () => {
    const cfg = renderGitConfig({ name: 'a "b" \\ c', email: "x@y" });
    expect(cfg).toContain('name = "a \\"b\\" \\\\ c"');
    expect(cfg).toContain(`helper = ${GIT_HELPER_FILE}`);
    expect(renderGitConfig(null)).not.toContain("[user]");
  });
});

describe("generated files with real git", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "t3m-git-"));
  const hub = path.join(dir, "hub.json");
  const helper = path.join(dir, "credential-helper");
  const sysConfig = path.join(dir, "gitconfig");
  const token = "t3mh_environment-secret";
  writeFileSync(hub, JSON.stringify({url:"http://t3m-gateway:8318", token, modules:["git"]}));
  writeFileSync(helper, GIT_CREDENTIAL_HELPER.replaceAll(GIT_HUB_CONFIG_FILE, hub), {mode:0o755});
  writeFileSync(sysConfig, renderGitConfig({name:"alice",email:"alice@t3.invalid"}, [{host:"github.com"},{host:"git.lan:3000",allowHttp:true}]).replace(GIT_HELPER_FILE,helper));
  const env = {...process.env, GIT_CONFIG_SYSTEM:sysConfig,GIT_CONFIG_GLOBAL:"/dev/null",GIT_TERMINAL_PROMPT:"0",HOME:dir};
  function git(args: string[], input?: string) {
    return execFileSync("git", args, {env,input,cwd:dir,encoding:"utf8",stdio:["pipe","pipe","pipe"]});
  }
  function fill(url: string) { try {return git(["credential","fill"],`url=${url}\n\n`);} catch {return "failed";} }
  it("serves only the env token at the gateway's exact scheme, host and port", () => {
    expect(fill("http://t3m-gateway:8318/git/github.com/a/b.git")).toContain(`username=t3m\npassword=${token}`);
    for (const url of ["https://github.com/a/b.git","http://evil:8318/a/b.git","http://t3m-gateway:8319/a/b.git","https://t3m-gateway:8318/a/b.git"]) expect(fill(url)).not.toContain("password=");
  });
  it("rewrites remotes through the gateway, with HTTP opt-in", () => {
    git(["init", "--quiet"]);
    for (const [remote, expected] of [["https://github.com/a/b.git","http://t3m-gateway:8318/git/github.com/a/b.git"],["http://git.lan:3000/a/b.git","http://t3m-gateway:8318/git/git.lan:3000/a/b.git"],["http://github.com/a/b.git","http://github.com/a/b.git"]]) {
      git(["config","remote.origin.url",remote!]);
      expect(git(["remote","get-url","origin"]).trim()).toBe(expected);
    }
  });
  it("ignores credential store and erase", () => {
    git(["credential","reject"],"protocol=http\nhost=t3m-gateway:8318\n\n");
    expect(fill("http://t3m-gateway:8318/x")).toContain(token);
  });
  it("checks gateway credentials and never prints the token", () => {
    const out = execFileSync("sh",["-c",GIT_CHECK_SCRIPT],{env:{...env,T3M_GATEWAY:"http t3m-gateway:8318",T3M_CHECKS:gitCheckInput([{host:"github.com"}])},encoding:"utf8"});
    expect(out).not.toContain(token);
    expect(parseGitCheck(out)).toEqual([{host:"github.com",protocol:"https",ok:true}]);
  });
  it("fails closed if the token file is unreadable or Git is disabled", () => {
    for (const content of ["{}","not JSON"]) {
      writeFileSync(hub,content);
      expect(fill("http://t3m-gateway:8318/x")).not.toContain("password=");
    }
    writeFileSync(hub,JSON.stringify({url:"http://t3m-gateway:8318",token,modules:["git"]}));
  });
});

describe("parseGitCheck", () => {
  it("parses lines and scrubs anything password-like", () => {
    expect(parseGitCheck("ok https github.com\nfail http git.lan:3000 git said: x password=abc |\njunk\n")).toEqual([
      { ok: true, protocol: "https", host: "github.com" },
      { ok: false, protocol: "http", host: "git.lan:3000", detail: "git said: x password=… |" },
    ]);
  });
});

describe("container archive", () => {
  it("writes the files with the right owners and modes", async () => {
    const { packFiles } = await import("../server/docker.js");
    const { gitTarFiles } = await import("../server/git.js");
    const tar = await import("tar-stream");
    const buf = await packFiles(
      gitTarFiles(
        { gitAuthor: DEFAULT_GIT_AUTHOR, gitCredentials: [{ host: "github.com", token: "t", updatedAt: 0 }] },
        { env: "alice", hostname: "t3-alice" },
      ),
    );
    const entries: { name: string; mode?: number; uid?: number; gid?: number; type?: string | null }[] = [];
    const extract = tar.extract();
    await new Promise<void>((resolve, reject) => {
      extract.on("entry", (h, stream, next) => {
        entries.push({ name: h.name, mode: h.mode, uid: h.uid, gid: h.gid, type: h.type });
        stream.on("end", next);
        stream.resume();
      });
      extract.on("finish", resolve);
      extract.on("error", reject);
      extract.end(buf);
    });
    expect(entries).toEqual([
      { name: "etc/gitconfig", mode: 0o644, uid: 0, gid: 0, type: "file" },
      { name: "etc/t3m-git/", mode: 0o755, uid: 0, gid: 0, type: "directory" },
      { name: "etc/t3m-git/credential-helper", mode: 0o755, uid: 0, gid: 0, type: "file" },
      { name: "etc/t3m-git/credentials", mode: 0o640, uid: 0, gid: 1000, type: "file" },
    ]);
  });
});
