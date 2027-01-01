import { BRAND, brandEnv, SKILLS_SYNC_OPERATION, type SyncedSkill } from "@repo/contracts";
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

  it("never deletes a folder that was the user's first: one it wrote over with Overwrite, or adopted as it was the same", async () => {
    const { put, read, at, sync } = setup();
    const both = [skill("triage"), skill("deploy")];
    put(at("triage"), "---\nname: triage\n---\nMine");
    put(at("deploy"), skill("deploy").body);
    expect((await sync(both)).harnesses[0]).toMatchObject({ installed: ["deploy"], differs: ["triage"] });
    await sync(both, { overwrite: ["triage"] });
    expect(read("triage")).toContain("Do it.");
    // Kept up to date from now on, and only forgotten once the board no longer sends them.
    await sync([skill("triage", "v2"), skill("deploy", "v2")]);
    expect((await sync([])).harnesses[0]).toMatchObject({ removed: [] });
    for (const name of ["triage", "deploy"]) expect(read(name)).toContain("v2");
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
});
