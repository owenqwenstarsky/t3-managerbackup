// Fixtures: a local "upstream" repository and a t3code project pointing at it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeCtx } from "../scripts/lib/workspace.ts";
import type { Ctx } from "../scripts/lib/workspace.ts";

process.env.NO_COLOR = "1";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
Object.assign(process.env, GIT_ENV);

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();
}

export interface Fixture {
  upstream: string;
  root: string;
  ctx: Ctx;
  logs: string[];
  /** Writes files in upstream and commits them; null deletes. Returns the new sha. */
  commit(files: Record<string, string | Buffer | null>, message?: string): string;
  pin(sha: string): void;
  /** Path inside the checkout. */
  co(p: string): string;
  patch(p: string): string;
  output(): string;
}

export function fixture(initial: Record<string, string | Buffer>): Fixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-test-"));
  const upstream = path.join(base, "upstream");
  const root = path.join(base, "project");
  fs.mkdirSync(upstream);
  fs.mkdirSync(path.join(root, "patches"), { recursive: true });
  sh(upstream, "init", "-q", "-b", "main");
  sh(upstream, "config", "uploadpack.allowFilter", "true");
  sh(upstream, "config", "uploadpack.allowAnySHA1InWant", "true");
  const logs: string[] = [];
  const f: Fixture = {
    upstream,
    root,
    ctx: makeCtx(root, (l) => logs.push(l)),
    logs,
    commit(files, message = "change") {
      for (const [p, content] of Object.entries(files)) {
        const abs = path.join(upstream, p);
        if (content === null) fs.rmSync(abs);
        else {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, content);
        }
      }
      sh(upstream, "add", "-A");
      sh(upstream, "commit", "-q", "-m", message);
      return sh(upstream, "rev-parse", "HEAD");
    },
    pin(sha) {
      fs.writeFileSync(path.join(root, "upstream.json"), JSON.stringify({ repo: `file://${upstream}`, commit: sha }, null, 2) + "\n");
    },
    co: (p) => path.join(root, ".build", "t3code", p),
    patch: (p) => path.join(root, "patches", `${p}.patch`),
    output: () => logs.join("\n"),
  };
  f.ctx.packagesDir = path.join(root, "shared-packages");
  f.pin(f.commit(initial, "initial"));
  return f;
}

/** Gives every patch without one the preamble `check` requires. */
export function explainPatches(f: Fixture): void {
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".patch") && !fs.readFileSync(full, "utf8").startsWith("#")) {
        fs.writeFileSync(full, Buffer.concat([Buffer.from("# Why: test fixture.\n"), fs.readFileSync(full)]));
      }
    }
  };
  walk(f.ctx.patchesDir);
}

export const lines = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n") + "\n";
