import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  normalizeSkillPath,
  parseFrontmatter,
  skillIssues,
  skillTemplate,
  slugifySkillName,
  validateSkillName,
  withFrontmatter,
  yamlScalar,
} from "../server/skills";
import { ConflictError, SkillStore, looksLikeText, serialQueue, staleGenerationFiles } from "../server/skillstore";
import { readZip, writeZip, ZipError } from "../server/zip";

const SCRIPT = path.resolve(__dirname, "../../../images/t3-env/lib/agent-guidance.sh");
const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));

describe("skill names and paths", () => {
  it("accepts kebab-case names only", () => {
    expect(validateSkillName("code-review")).toBeNull();
    expect(validateSkillName("a1")).toBeNull();
    expect(validateSkillName("Code")).toMatch(/lowercase/);
    expect(validateSkillName("a--b")).toMatch(/lowercase/);
    expect(validateSkillName("-a")).toMatch(/lowercase/);
    expect(validateSkillName("a".repeat(65))).toMatch(/64/);
    expect(validateSkillName("ptero-servers")).toMatch(/built-in/);
  });

  it("slugifies upload names", () => {
    expect(slugifySkillName("My Skill.zip")).toBe("my-skill");
    expect(slugifySkillName("Café  Notes!")).toBe("cafe-notes");
    expect(slugifySkillName("___")).toBe("");
  });

  it("normalizes paths and refuses escapes", () => {
    expect(normalizeSkillPath("./refs\\a.md")).toEqual({ path: "refs/a.md" });
    expect(normalizeSkillPath("a/../b")).toHaveProperty("error");
    expect(normalizeSkillPath("/")).toHaveProperty("error");
    expect(normalizeSkillPath("a//b")).toHaveProperty("error");
    expect(normalizeSkillPath("x/.t3m-managed")).toHaveProperty("error");
    expect(normalizeSkillPath("a\u0000b")).toHaveProperty("error");
    expect(normalizeSkillPath("1/2/3/4/5/6/7/8.md")).toHaveProperty("error");
  });
});

describe("SKILL.md frontmatter", () => {
  it("reads plain, quoted and block values", () => {
    const fm = parseFrontmatter('---\nname: x\ndescription: "Use it: always"\nallowed-tools: Read\n---\n# Body\n');
    expect(fm).toMatchObject({ name: "x", description: "Use it: always", body: "# Body\n" });
    expect(parseFrontmatter("---\nname: 'it''s'\ndescription: >\n  one\n  two\n---\n").description).toBe("one two");
    expect(parseFrontmatter("---\nname: a\ndescription: |\n  one\n  two\n---\n").description).toBe("one\ntwo");
    expect(parseFrontmatter("# no frontmatter").head).toBeNull();
  });

  it("quotes only when needed", () => {
    expect(yamlScalar("Reviews code")).toBe("Reviews code");
    expect(yamlScalar("Use when: x")).toBe('"Use when: x"');
    expect(yamlScalar("yes")).toBe('"yes"');
    expect(yamlScalar("- dash")).toBe('"- dash"');
    for (const v of ["a: b", "#x", "line\nbreak", 'say "hi"', "trailing "]) expect(parseFrontmatter(`---\ndescription: ${yamlScalar(v)}\n---\n`).description).toBe(v);
  });

  it("sets name and description, keeping other keys and the body", () => {
    const text = "---\nname: old\nlicense: MIT\ndescription: >\n  long\n  text\nallowed-tools: Read\n---\n\n# Hi\n";
    const out = withFrontmatter(text, { name: "new", description: "Short: one" });
    expect(out).toBe('---\nname: new\nlicense: MIT\ndescription: "Short: one"\nallowed-tools: Read\n---\n\n# Hi\n');
    expect(withFrontmatter("# Body\n", { name: "a", description: "b" })).toBe("---\nname: a\ndescription: b\n---\n\n# Body\n");
    expect(withFrontmatter("---\nlicense: MIT\n---\nx", { name: "a", description: "b" })).toBe("---\nname: a\ndescription: b\nlicense: MIT\n---\n\nx");
  });

  it("reports what agents would trip over", () => {
    expect(skillIssues("a", undefined)[0]).toMatch(/no SKILL.md/);
    expect(skillIssues("a", "# x")[0]).toMatch(/no frontmatter/);
    expect(skillIssues("a", "---\nname: b\n---\n")).toHaveLength(2);
    expect(skillIssues("a", skillTemplate("a", "Does a"))).toEqual([]);
  });
});

describe("zip", () => {
  it("reports an out-of-bounds file header as a damaged archive", () => {
    const zip = writeZip([{ path: "SKILL.md", data: Buffer.from("description") }]);
    const directory = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(zip.length, directory + 42);
    expect(() => readZip(zip, { maxEntries: 1, maxEntryBytes: 1024, maxTotalBytes: 1024 })).toThrow(ZipError);
  });

  it("round-trips and enforces limits", () => {
    const zip = writeZip([
      { path: "s/SKILL.md", data: Buffer.from("hello") },
      { path: "s/bin.dat", data: Buffer.from([0, 1, 2, 255]) },
    ]);
    const limits = { maxEntryBytes: 1024, maxTotalBytes: 4096, maxEntries: 10 };
    expect(readZip(zip, limits).map((e) => [e.path, [...e.data]])).toEqual([
      ["s/SKILL.md", [...Buffer.from("hello")]],
      ["s/bin.dat", [0, 1, 2, 255]],
    ]);
    expect(() => readZip(zip, { ...limits, maxEntryBytes: 4 })).toThrow(/larger/);
    expect(() => readZip(Buffer.from("nope, not a zip at all........"), limits)).toThrow(/zip/);
  });
});

describe("SkillStore", () => {
  const store = () => new SkillStore(path.join(tmp("t3m-skills-"), "skills"));

  it("creates, edits, moves, renames and deletes", () => {
    const s = store();
    s.create("review", "Reviews code");
    expect(() => s.create("review", "")).toThrow(ConflictError);
    s.writeFile("review", "refs/a.md", Buffer.from("# A"));
    expect(s.read("review", "refs/a.md")).toMatchObject({ encoding: "utf8", content: "# A" });
    s.writeFile("review", "img.bin", Buffer.from([0, 159, 146, 150]));
    expect(s.read("review", "img.bin").encoding).toBe("base64");
    expect(s.move("review", "refs", "docs")).toBe("docs");
    expect(s.summary("review").files.map((f) => f.path)).toEqual(["docs/a.md", "img.bin", "SKILL.md"].sort((a, b) => a.localeCompare(b)));
    expect(() => s.writeFile("review", "docs/a.md/x", Buffer.from(""))).toThrow(/is a file/);
    expect(() => s.deleteFile("review", "SKILL.md")).toThrow(/needs its SKILL.md/);
    s.deleteFile("review", "docs");
    expect(s.summary("review").files.map((f) => f.path)).toEqual(["img.bin", "SKILL.md"].sort((a, b) => a.localeCompare(b)));
    s.rename("review", "code-review");
    const sum = s.summary("code-review");
    expect(sum.issues).toEqual([]);
    expect(sum.description).toBe("Reviews code");
    s.deleteSkill("code-review");
    expect(s.list()).toEqual([]);
  });

  it("enforces size limits", () => {
    const s = store();
    s.create("big", "x");
    expect(() => s.writeFile("big", "a.bin", Buffer.alloc(1024 * 1024 + 1))).toThrow(/limited/);
  });

  it("imports folders and zips, asks before replacing", () => {
    const s = store();
    const md = (name: string) => Buffer.from(skillTemplate(name, "Desc"));
    const r = s.import(
      [
        { path: "upload/one/SKILL.md", data: md("one") },
        { path: "upload/one/ref/x.md", data: Buffer.from("x") },
        { path: "upload/two/SKILL.md", data: md("two") },
        { path: "upload/README.md", data: Buffer.from("stray") },
        { path: "upload/one/.DS_Store", data: Buffer.from("") },
      ],
      {},
    );
    expect(r.skills).toEqual(["one", "two"]);
    expect(r.skipped.sort()).toEqual(["upload/README.md", "upload/one/.DS_Store"]);
    expect(s.summary("one").files.map((f) => f.path)).toEqual(["ref/x.md", "SKILL.md"]);
    expect(() => s.import([{ path: "one/SKILL.md", data: md("one") }], {})).toThrow(ConflictError);
    s.import([{ path: "one/SKILL.md", data: md("one") }], { replace: true });
    expect(s.summary("one").files.map((f) => f.path)).toEqual(["SKILL.md"]);
    // A zip with SKILL.md at the top is named after its frontmatter, then the zip.
    const zip = writeZip([{ path: "SKILL.md", data: Buffer.from("---\ndescription: d\n---\n") }]);
    expect(s.import([{ path: "My Thing.zip", data: zip }], {}).skills).toEqual(["my-thing"]);
    // The zip download imports back as the same skill.
    expect(s.import([{ path: "two.zip", data: s.zip("two") }], { replace: true }).skills).toEqual(["two"]);
    expect(() => s.import([{ path: "notes.md", data: Buffer.from("x") }], {})).toThrow(/No SKILL.md/);
    // Into a skill: plain files, zips stay zips.
    s.import([{ path: "a.zip", data: zip }], { into: { skill: "two", dir: "assets" } });
    expect(s.summary("two").files.map((f) => f.path)).toContain("assets/a.zip");
  });

  it("builds a new generation per change for the environments", () => {
    const s = store();
    s.create("a", "x");
    s.writeFile("a", "run.sh", Buffer.from("#!/bin/sh\necho hi\n"));
    const files = s.tarFiles();
    const gen = s.generation();
    expect(files.at(-1)).toEqual({ name: "etc/t3m-agent/skills/current", content: `${gen}\n`, mode: 0o644 });
    expect(files.find((f) => f.name.endsWith("/a/run.sh"))?.mode).toBe(0o755);
    expect(files.find((f) => f.name.endsWith("/a/SKILL.md"))?.name).toBe(`etc/t3m-agent/skills/${gen}/a/SKILL.md`);
    s.writeFile("a", "run.sh", Buffer.from("changed"));
    expect(s.generation()).not.toBe(gen);
  });

  it("limits what one upload may unpack, across all its zips", () => {
    const s = store();
    const mb = Buffer.alloc(1024 * 1024, 0x61);
    // Each zip is small and under the limit on its own; together they unpack past 32 MB.
    const zip = (name: string) => writeZip([{ path: `${name}/SKILL.md`, data: Buffer.from(skillTemplate(name, "d")) }, ...Array.from({ length: 17 }, (_, i) => ({ path: `${name}/f${i}.txt`, data: mb }))]);
    const a = zip("a");
    expect(a.length).toBeLessThan(1024 * 1024);
    expect(() => s.import([{ path: "a.zip", data: a }, { path: "b.zip", data: zip("b") }], {})).toThrow(/upload unpacks to more than 32(\.0)? MB/);
    expect(s.list()).toEqual([]);
  });

  it("refuses the store's own temporary file names", () => {
    expect(normalizeSkillPath("big.t3m-tmp")).toHaveProperty("error");
    expect(normalizeSkillPath("dir/x.t3m-tmp")).toHaveProperty("error");
    const s = store();
    s.create("a", "x");
    expect(() => s.writeFile("a", "big.t3m-tmp", Buffer.from("x"))).toThrow(/reserved/);
  });

  it("lists each generation's files so a stopped environment can empty them", () => {
    const s = store();
    s.create("a", "x");
    s.writeFile("a", "refs/b.md", Buffer.from("b"));
    const b = s.bundle();
    expect(b.paths).toEqual(["a/refs/b.md", "a/SKILL.md"]);
    const list = b.files.find((f) => f.name === `etc/t3m-agent/skills/${b.gen}/.files`);
    expect(list?.content).toBe("a/refs/b.md\na/SKILL.md\n");
    expect(staleGenerationFiles(b.gen, String(list!.content))).toEqual([
      { name: `etc/t3m-agent/skills/${b.gen}/a/refs/b.md`, content: "", mode: 0o644 },
      { name: `etc/t3m-agent/skills/${b.gen}/a/SKILL.md`, content: "", mode: 0o644 },
    ]);
    // Anything that isn't a skill file's path (it's read back from the environment) is ignored.
    expect(staleGenerationFiles(b.gen, "../../etc/passwd\na/../../x\n/abs\nBad/x\na\n")).toEqual([]);
    expect(staleGenerationFiles("../x", "a/SKILL.md")).toEqual([]);
  });

  it("tells text from binary", () => {
    expect(looksLikeText(Buffer.from("héllo"))).toBe(true);
    expect(looksLikeText(Buffer.from([0x68, 0, 0x69]))).toBe(false);
    expect(looksLikeText(Buffer.from([0xff, 0xfe, 0x41]))).toBe(false);
  });
});

describe("serialQueue", () => {
  it("runs pushes one at a time, in order, even after a failure", async () => {
    const q = serialQueue();
    const log: string[] = [];
    const step = (name: string, ms: number, fail = false) =>
      q(async () => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([step("a", 30, true), step("b", 1), step("c", 5)]);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  });
});

describe("agent-guidance.sh global skills", () => {
  function setup() {
    const dir = tmp("t3m-gskills-");
    const home = path.join(dir, "home");
    const root = path.join(dir, "skills");
    mkdirSync(home, { recursive: true });
    const publish = (gen: string, skills: Record<string, Record<string, string>>) => {
      for (const [name, files] of Object.entries(skills)) {
        for (const [p, content] of Object.entries(files)) {
          const full = path.join(root, gen, name, p);
          mkdirSync(path.dirname(full), { recursive: true });
          writeFileSync(full, content);
        }
      }
      mkdirSync(path.join(root, gen), { recursive: true });
      writeFileSync(path.join(root, "current"), `${gen}\n`);
    };
    const run = () =>
      execFileSync("bash", [SCRIPT], {
        env: { ...process.env, HOME: home, T3M_TOOLS_FILE: "/nonexistent", T3M_INSTRUCTIONS_FILE: "/nonexistent", T3M_GLOBAL_SKILLS: root, T3M_HUB_CONFIG: "/nonexistent" },
      }).toString();
    return { home, publish, run };
  }

  it("installs, updates and removes global skills, leaving others alone", () => {
    const e = setup();
    mkdirSync(path.join(e.home, ".claude/skills/mine"), { recursive: true });
    writeFileSync(path.join(e.home, ".claude/skills/mine/SKILL.md"), "user's");
    e.publish("g1", { review: { "SKILL.md": "v1", "ref/a.md": "a" }, mine: { "SKILL.md": "global mine" } });
    const out = e.run();
    for (const agent of [".claude", ".codex"]) {
      expect(readFileSync(path.join(e.home, agent, "skills/review/SKILL.md"), "utf8")).toBe("v1");
      expect(readFileSync(path.join(e.home, agent, "skills/review/ref/a.md"), "utf8")).toBe("a");
      expect(readFileSync(path.join(e.home, agent, "skills/review/.t3m-managed"), "utf8")).toMatch(/^global:/);
    }
    expect(out).toMatch(/mine exists and isn't a global skill/);
    expect(readFileSync(path.join(e.home, ".claude/skills/mine/SKILL.md"), "utf8")).toBe("user's");
    expect(readFileSync(path.join(e.home, ".codex/skills/mine/SKILL.md"), "utf8")).toBe("global mine");

    e.publish("g2", { review: { "SKILL.md": "v2" } });
    e.run();
    expect(readFileSync(path.join(e.home, ".claude/skills/review/SKILL.md"), "utf8")).toBe("v2");
    expect(existsSync(path.join(e.home, ".claude/skills/review/ref"))).toBe(false);
    expect(existsSync(path.join(e.home, ".codex/skills/mine"))).toBe(false);
    expect(existsSync(path.join(e.home, ".claude/skills/mine"))).toBe(true);

    e.publish("g3", {});
    e.run();
    expect(existsSync(path.join(e.home, ".claude/skills/review"))).toBe(false);
  });
});
