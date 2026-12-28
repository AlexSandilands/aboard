import {
  AUTOMATION_SDK_SCOPE,
  AUTOMATION_SDK_SNIPPETS,
  automationsSkillFile,
  BOARD_AGENTS_SNIPPET,
  boardSkillFile,
  BRAND,
  builtinSkills,
  checkAutomationDraft,
  BUILTIN_PLAN_SKILL_BODY,
  BUILTIN_REVIEW_SKILL_BODY,
  SELF_LINK_ENV_RULE,
  SELF_LINK_FAILED,
  SELF_LINK_HOSTS,
  SELF_LINK_OTHER_HOST,
  SELF_LINK_T3_REFUSED,
  SELF_LINK_WHEN,
  parseSkillFrontmatter,
  SHIPPED_SKILLS,
} from "@repo/contracts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFileMemo, discoverSkills } from "./skills.ts";

function skill(dir: string, folder: string, frontmatter: string) {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, "SKILL.md"), `---\n${frontmatter}\n---\n\n# Body\n`);
}

describe("skills", () => {
  it("parses name and description, quoted or not", () => {
    expect(parseSkillFrontmatter('---\nname: "review-loop"\ndescription: Review it.\n---\nbody')).toEqual({
      name: "review-loop",
      description: "Review it.",
    });
    expect(parseSkillFrontmatter("no frontmatter")).toEqual({ name: null, description: null });
  });

  it("finds global and project skills, project first", async () => {
    const home = mkdtempSync(join(tmpdir(), "skills-home-"));
    const work = mkdtempSync(join(tmpdir(), "skills-work-"));
    skill(join(home, ".claude/skills"), "review-loop", "name: review-loop\ndescription: Loop it");
    skill(join(home, ".copilot/skills"), "copilot-review", "description: From Copilot");
    skill(join(work, ".github/skills"), "pr-review", "name: pr-review");
    mkdirSync(join(home, ".claude/skills", "not-a-skill"), { recursive: true });

    const found = await discoverSkills({ homeDir: home, workspaceRoot: work });
    expect(found.map((s) => [s.source, s.name, s.root])).toEqual([
      ["project", "pr-review", ".github/skills"],
      ["global", "copilot-review", "~/.copilot/skills"],
      ["global", "review-loop", "~/.claude/skills"],
    ]);
    expect(found[2]?.path).toBe(join(home, ".claude/skills", "review-loop", "SKILL.md"));
    expect(await discoverSkills({ homeDir: join(home, "missing") })).toEqual([]);
  });

  it("reads a skill's file again only once it changed", async () => {
    const home = mkdtempSync(join(tmpdir(), "skills-home-"));
    const folder = join(home, ".claude/skills");
    skill(folder, "triage", "description: Old");
    skill(folder, "deploy", "description: Ship it");
    const read: string[] = [];
    let now = Date.now() + 60_000;
    const files = createFileMemo({
      now: () => now,
      read: async (path) => {
        read.push(path);
        return readFileSync(path, "utf8");
      },
    });
    const described = async () => (await discoverSkills({ homeDir: home }, files)).map((s) => s.description);
    expect(await described()).toEqual(["Ship it", "Old"]);
    expect(await described()).toEqual(["Ship it", "Old"]);
    expect(read).toHaveLength(2);

    // Of the same size: what tells is when it was written. Set here, as Windows can give two quick writes the same time,
    // which the clock above, a minute ahead, takes for settled.
    skill(folder, "triage", "description: New");
    const later = new Date(Date.now() + 1000);
    utimesSync(join(folder, "triage", "SKILL.md"), later, later);
    expect(await described()).toEqual(["Ship it", "New"]);
    expect(read).toHaveLength(3);
    rmSync(join(folder, "deploy"), { recursive: true });
    expect(await described()).toEqual(["New"]);

    // Written a moment ago: the next write could leave it looking the same, so it isn't kept yet.
    now = Date.now();
    skill(folder, "triage", "description: Now");
    await described();
    await described();
    expect(read).toHaveLength(5);
  });

  // The server hands the built-in skill to agents from contracts; the repo ships it as a file too.
  it("keeps skills/aboard-review/SKILL.md identical to the built-in body", () => {
    const file = readFileSync(new URL("../../../skills/aboard-review/SKILL.md", import.meta.url), "utf8");
    const body = file.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n\n/, "");
    expect(body).toBe(BUILTIN_REVIEW_SKILL_BODY);
  });

  // Cortex installs these on every machine from contracts, frontmatter and all.
  it.each(["plan", "review"])("keeps skills/aboard-%s/SKILL.md identical to the built-in skill", (kind) => {
    const file = readFileSync(new URL(`../../../skills/aboard-${kind}/SKILL.md`, import.meta.url), "utf8");
    const builtin = builtinSkills().find((s) => s.name === `${BRAND.id}-${kind}`)!;
    expect(file.replace(/\r\n/g, "\n")).toBe(builtin.file());
  });

  it("keeps skills/aboard-plan/SKILL.md identical to the built-in body", () => {
    const file = readFileSync(new URL("../../../skills/aboard-plan/SKILL.md", import.meta.url), "utf8");
    const body = file.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n\n/, "");
    expect(body).toBe(BUILTIN_PLAN_SKILL_BODY);
  });

  // The server installs and syncs the board's skills from contracts; the repo ships the same files. After editing
  // skills/aboard or skills/aboard-automations, `pnpm skill:embed` regenerates contracts' copy.
  const shipped = (folder: string, name: string) =>
    readFileSync(new URL(`../../../skills/${folder}/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

  it("keeps skills/aboard/SKILL.md and AGENTS-snippet.md identical to the embedded text", () => {
    expect(shipped("aboard", "SKILL.md")).toBe(boardSkillFile());
    expect(shipped("aboard", "AGENTS-snippet.md")).toBe(BOARD_AGENTS_SNIPPET);
  });

  it.each(["SKILL.md", "AGENTS-snippet.md"])("%s says what the self-link registry says", (name) => {
    const text = shipped("aboard", name).replace(/`/g, "").replace(/\s+/g, " ");
    const lookups = SELF_LINK_HOSTS.flatMap((host) =>
      host.lookups.map((l) => (l.kind === "env" ? `$${l.name}` : l.kind === "tool" ? l.name : l.where)),
    );
    const rules = [SELF_LINK_WHEN, SELF_LINK_T3_REFUSED, SELF_LINK_ENV_RULE, SELF_LINK_OTHER_HOST, SELF_LINK_FAILED];
    expect([...lookups, ...rules].filter((line) => !text.includes(line))).toEqual([]);
    expect(text).not.toMatch(/no environment variable/i);
  });

  it("names no T3 tool that no longer exists in anything shipped to agents", () => {
    const root = new URL("../../../", import.meta.url);
    const stale = ["t3_thread", "configuration"].join("_");
    const files = ["skills", "packages/contracts/src", "apps/server/src/mcp", "apps/server/src/sail"].flatMap((dir) =>
      readdirSync(new URL(dir, root), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.(ts|md)$/.test(file) && !file.endsWith(".test.ts"))
        .map((file) => `${dir}/${file}`),
    );
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => readFileSync(new URL(file, root), "utf8").includes(stale))).toEqual([]);
  });

  it("tells agents to capture, look at and attach screenshots of UI changes", () => {
    for (const text of [boardSkillFile(), BOARD_AGENTS_SNIPPET]) {
      expect(text).toContain("screen capture");
      expect(text).toContain("images: [");
      expect(text).toContain("JPEG");
    }
  });

  it("keeps skills/aboard-automations/SKILL.md identical to the embedded text", () => {
    expect(shipped("aboard-automations", "SKILL.md")).toBe(automationsSkillFile());
  });

  it("ships a folder for each skill the board installs, named after its id", () => {
    expect(SHIPPED_SKILLS.map((s) => s.id)).toEqual([BRAND.id, `${BRAND.id}-automations`]);
    for (const shippedSkill of SHIPPED_SKILLS) {
      expect(shippedSkill.file()).toContain(`name: ${shippedSkill.id}\n`);
    }
  });

  // The editor's reference sheet and the authoring skill teach the same snippets; one source keeps them from drifting.
  it("lists every value an action is given in skills/aboard-automations/SKILL.md", () => {
    const text = shipped("aboard-automations", "SKILL.md");
    const names = AUTOMATION_SDK_SCOPE.flatMap((v) => [v.prompt, v.env, v.stdin]).filter((n): n is string => !!n);
    expect(names.filter((name) => !text.includes(name))).toEqual([]);
  });

  // The worked examples are drafts: each must be one the board accepts, with the script above it as its body.
  it("only shows drafts in skills/aboard-automations/SKILL.md that the board accepts", () => {
    const text = shipped("aboard-automations", "SKILL.md");
    const blocks = [...text.matchAll(/^```(\w+)\n([\s\S]*?)\n```$/gm)].map((m) => ({ lang: m[1]!, code: m[2]! }));
    const drafts = blocks.flatMap((block, i) => {
      if (block.lang !== "json" || !block.code.includes('"trigger"')) return [];
      const script = blocks
        .slice(0, i)
        .reverse()
        .find((b) => ["python", "js", "powershell", "sh"].includes(b.lang));
      return [JSON.parse(block.code.replace('"<the script above>"', JSON.stringify(script?.code ?? ""))) as object];
    });
    expect(drafts.length).toBeGreaterThanOrEqual(3);
    for (const draft of drafts) {
      expect(checkAutomationDraft(draft as Record<string, unknown>)).toMatchObject({ ok: true });
    }
  });

  it("quotes the editor's script snippets in skills/aboard-automations/SKILL.md", () => {
    const text = shipped("aboard-automations", "SKILL.md");
    for (const [language, snippets] of Object.entries(AUTOMATION_SDK_SNIPPETS)) {
      for (const snippet of snippets) {
        expect(text, `${language}: ${snippet.title}`).toContain(snippet.code);
      }
    }
  });
});
