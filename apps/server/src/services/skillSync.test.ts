import { boardSkillFile, BRAND, brandEnv, SKILLS_SYNC_OPERATION, type SyncedSkill } from "@repo/contracts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { skillOperations } from "../fleet/runner/skillOperations.ts";
import { createTestHarness } from "../test/harness.ts";
import { harnessHomesFrom } from "./skillSync.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const tempHome = (prefix = "skill-sync-home-") => {
  const home = mkdtempSync(join(tmpdir(), prefix));
  homes.push(home);
  return home;
};

const skill = (name: string, text = "Do it.", files: Record<string, string> = {}): SyncedSkill => ({
  name,
  body: `---\nname: ${name}\n---\n${text}`,
  files,
});

/** A runner's machine side, with the user's home a throwaway folder: what Cortex's `skills.sync` reaches. */
function setup() {
  const home = tempHome();
  const h = createTestHarness({ userHome: home, role: "runner" });
  const at = (name: string, file = "SKILL.md", harness = ".claude") => join(home, harness, "skills", name, file);
  const read = (name: string, file?: string, harness?: string) => readFileSync(at(name, file, harness), "utf8");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  /** As the job runs it: the operation's own arguments schema, then its run. */
  const sync = (skills: SyncedSkill[], opts: { harnesses?: string[]; overwrite?: string[] } = {}) =>
    h.services.skillSync.sync(
      SKILLS_SYNC_OPERATION.args.parse({ skills, harnesses: opts.harnesses ?? ["claude"], overwrite: opts.overwrite }),
    );
  return { home, h, at, read, put, sync };
}

describe("skills.sync on a machine", () => {
  // A Mac's or Windows' disk reads `Deploy/` and `deploy/` as one folder. Linux's can't, so a link stands in for it:
  // the folder the board wrote as `Deploy` is also there as `deploy`. Those disks are the real thing, and a link needs
  // rights on Windows, so this runs where the stand-in is needed.
  it.skipIf(process.platform === "win32" || process.platform === "darwin")(
    "keeps a skill renamed by case alone, in one sync, on a disk that ignores case",
    async () => {
      for (const text of ["Deploy it.", "Deploy it, now with checks."]) {
        const { at, read, sync } = setup();
        await sync([skill("Deploy", "Deploy it.", { "ref/steps.md": "steps" })]);
        renameSync(dirname(at("Deploy")), dirname(at("deploy")));
        symlinkSync(dirname(at("deploy")), dirname(at("Deploy")));

        const renamed = await sync([skill("deploy", text)]);
        expect(renamed.harnesses[0]).toMatchObject({ installed: ["deploy"], differs: [], removed: ["Deploy"] });
        expect(read("deploy")).toBe(skill("deploy", text).body);
        expect(existsSync(at("deploy", "ref/steps.md"))).toBe(false);
        // The board keeps it as its own: the next sync of the same skill finds it as written.
        expect((await sync([skill("deploy", text)])).harnesses[0]).toMatchObject({
          installed: ["deploy"],
          differs: [],
        });
      }
    },
  );

  it("installs the skills it is sent, updates them, and takes away one no longer sent", async () => {
    const { at, read, sync } = setup();
    const first = await sync([skill(BRAND.id, "v1"), skill("triage", "Triage.", { "ref/notes.md": "notes" })]);
    expect(first.harnesses).toEqual([
      expect.objectContaining({ harness: "claude", installed: [BRAND.id, "triage"], differs: [], removed: [] }),
    ]);
    expect(read(BRAND.id)).toContain("v1");
    expect(read("triage", "ref/notes.md")).toBe("notes");

    // A new version replaces the board's copy, and a file it no longer has goes.
    await sync([skill(BRAND.id, "v2"), skill("triage", "Triage.")]);
    expect(read(BRAND.id)).toContain("v2");
    expect(existsSync(at("triage", "ref/notes.md"))).toBe(false);
    expect(existsSync(at("triage", "ref"))).toBe(false);

    // Turned off on this machine: no longer sent, so taken away, folder and all.
    const off = await sync([skill(BRAND.id, "v2")]);
    expect(off.harnesses[0]).toMatchObject({ installed: [BRAND.id], removed: ["triage"], kept: [] });
    expect(existsSync(at("triage", ""))).toBe(false);
  });

  it("leaves a copy changed on the machine alone until Overwrite, and keeps one changed when it is taken away", async () => {
    const { read, put, at, sync } = setup();
    await sync([skill("triage"), skill("deploy")]);
    put(at("triage"), "---\nname: triage\n---\nMine");
    const differs = await sync([skill("triage", "New"), skill("deploy", "New")]);
    expect(differs.harnesses[0]).toMatchObject({ installed: ["deploy"], differs: ["triage"] });
    expect(read("triage")).toContain("Mine");

    const overwritten = await sync([skill("triage", "New"), skill("deploy", "New")], { overwrite: ["triage"] });
    expect(overwritten.harnesses[0]).toMatchObject({ installed: ["triage", "deploy"], differs: [] });
    expect(read("triage")).toContain("New");

    put(at("deploy"), "---\nname: deploy\n---\nMine too");
    const kept = await sync([skill("triage", "New")]);
    expect(kept.harnesses[0]).toMatchObject({ removed: [], kept: ["deploy"] });
    expect(read("deploy")).toContain("Mine too");
    // The board gave it up: it is the user's now, and nothing more is said of it.
    expect((await sync([skill("triage", "New")])).harnesses[0]).toMatchObject({ kept: [], removed: [] });
  });

  it("adopts an identical copy already there, and reports the machine's own skills", async () => {
    const { put, at, sync } = setup();
    put(at("triage"), skill("triage").body);
    put(at("mine"), "---\nname: mine\ndescription: My own\n---\nx");
    const result = await sync([skill("triage")]);
    expect(result.harnesses[0]).toMatchObject({ installed: ["triage"], differs: [] });
    expect(result.others).toEqual([{ name: "mine", description: "My own", root: "~/.claude/skills" }]);
    // Adopted: the board updates it from now on.
    await sync([skill("triage", "v2")]);
    expect(readFileSync(at("triage"), "utf8")).toContain("v2");
    // But the folder was the user's before: no longer sent, the board only forgets it.
    const off = await sync([]);
    expect(off.harnesses[0]).toMatchObject({ removed: [], kept: [] });
    expect(readFileSync(at("triage"), "utf8")).toContain("v2");
    // Forgotten: sent again later, it is adopted again rather than counted as the board's own.
    await sync([skill("triage", "v2")]);
    expect((await sync([])).harnesses[0]).toMatchObject({ removed: [] });
    expect(existsSync(at("triage"))).toBe(true);
  });

  it("never deletes a folder of the user's it wrote over with Overwrite", async () => {
    const { put, at, sync } = setup();
    put(at("triage"), "---\nname: triage\n---\nMine");
    expect((await sync([skill("triage")])).harnesses[0]).toMatchObject({ differs: ["triage"] });
    await sync([skill("triage")], { overwrite: ["triage"] });
    expect(readFileSync(at("triage"), "utf8")).toContain("Do it.");
    expect((await sync([])).harnesses[0]).toMatchObject({ removed: [] });
    expect(existsSync(at("triage"))).toBe(true);
  });

  it("takes the skills out of an agent app no longer listed, and installs into each one listed", async () => {
    const { home, at, sync } = setup();
    await sync([skill("triage")], { harnesses: ["claude", "codex"] });
    expect(existsSync(join(home, ".codex", "skills", "triage", "SKILL.md"))).toBe(true);
    const result = await sync([skill("triage")], { harnesses: ["claude"] });
    expect(result.harnesses.map((h) => [h.harness, h.removed])).toEqual([
      ["claude", []],
      ["codex", ["triage"]],
    ]);
    expect(existsSync(join(home, ".codex", "skills", "triage"))).toBe(false);
    expect(existsSync(at("triage"))).toBe(true);
  });

  it("refuses a file that would climb out of the skill's folder or replace its SKILL.md", () => {
    const { sync } = setup();
    expect(() => sync([skill("triage", "x", { "../evil.md": "x" })])).toThrow("Not a path inside the skill's folder");
    expect(() => sync([skill("triage", "x", { "SKILL.md": "x" })])).toThrow("SKILL.md is the skill's own text");
    expect(() => sync([{ ...skill("triage"), name: "../up" }])).toThrow(
      "Use letters, digits, - and _ in a skill's name",
    );
  });

  it("installs a run's skill without taking anything away, and never over a changed copy", async () => {
    const { h, read, put, at, sync } = setup();
    await sync([skill("deploy")]);
    await h.services.skillSync.install({ skills: [skill("triage")], harnesses: ["claude"] });
    expect(read("triage")).toContain("Do it.");
    expect(read("deploy")).toContain("Do it.");
    put(at("triage"), "---\nname: triage\n---\nMine");
    await h.services.skillSync.install({ skills: [skill("triage", "New")], harnesses: ["claude"] });
    expect(read("triage")).toContain("Mine");
  });

  it("reads one of the machine's own skills for skill.read", async () => {
    const { h, put, at } = setup();
    put(at("mine"), "---\nname: mine\n---\nMy text");
    const [, readOp] = skillOperations(() => h.services.skillSync);
    const run = (name: string) =>
      readOp!.run({
        args: { name },
        cwd: "",
        signal: new AbortController().signal,
        update: () => {},
        exec: () => Promise.reject(new Error("no")),
      });
    expect(await run("mine")).toEqual({ skill: { name: "mine", body: "---\nname: mine\n---\nMy text" } });
    expect(await run("nope")).toEqual({ skill: null });
  });

  it("keeps what each board installed apart: one board's sync never takes away another's", async () => {
    const home = tempHome();
    const a = createTestHarness({ userHome: home, role: "runner" });
    const b = createTestHarness({ userHome: home, role: "runner" });
    await a.services.skillSync.sync({ skills: [skill("from-a")], harnesses: ["claude"], overwrite: [] });
    await b.services.skillSync.sync({ skills: [skill("from-b")], harnesses: ["claude"], overwrite: [] });
    expect(existsSync(join(home, ".claude", "skills", "from-a", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".claude", "skills", "from-b", "SKILL.md"))).toBe(true);
  });
});

describe("where each agent app reads skills from", () => {
  it("installs where the harness's env var moves its folder", async () => {
    const home = tempHome();
    const copilotHome = tempHome("skill-sync-copilot-");
    const found = harnessHomesFrom({ COPILOT_HOME: copilotHome }, home);
    expect(found).toEqual({
      claude: join(home, ".claude"),
      copilot: copilotHome,
      codex: join(home, ".codex"),
      antigravity: join(home, ".gemini", "config"),
    });

    const h = createTestHarness({ userHome: home, harnessHomes: found, role: "runner" });
    const result = await h.services.skillSync.sync({
      skills: [{ name: BRAND.id, body: boardSkillFile(), files: {} }],
      harnesses: ["copilot"],
      overwrite: [],
    });
    expect(result.harnesses[0]!.path).toBe(join(copilotHome, "skills"));
    expect(readFileSync(join(copilotHome, "skills", BRAND.id, "SKILL.md"), "utf8")).toBe(boardSkillFile());
    expect(existsSync(join(home, ".copilot"))).toBe(false);
  });

  it("ignores the harnesses' env vars when the home is overridden, as the sandbox does", () => {
    const env = {
      [brandEnv("USER_HOME")]: "/sandbox/user",
      CLAUDE_CONFIG_DIR: "/real/.claude",
      CODEX_HOME: "/real/codex",
      GEMINI_HOME: "/real/gemini",
    };
    expect(harnessHomesFrom(env, "/sandbox/user")).toEqual({
      claude: join("/sandbox/user", ".claude"),
      copilot: join("/sandbox/user", ".copilot"),
      codex: join("/sandbox/user", ".codex"),
      antigravity: join("/sandbox/user", ".gemini", "config"),
    });
  });

  it("installs Antigravity's skills under ~/.gemini/config, which GEMINI_HOME doesn't move (agy ignores it)", async () => {
    const home = tempHome();
    const found = harnessHomesFrom({ GEMINI_HOME: "/somewhere/else" }, home);
    expect(found.antigravity).toBe(join(home, ".gemini", "config"));
    const h = createTestHarness({ userHome: home, harnessHomes: found, role: "runner" });
    await h.services.skillSync.sync({ skills: [skill("triage")], harnesses: ["antigravity"], overwrite: [] });
    expect(existsSync(join(home, ".gemini", "config", "skills", "triage", "SKILL.md"))).toBe(true);
  });
});
