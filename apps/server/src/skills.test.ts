import {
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
  SHIPPED_SKILLS,
} from "@repo/contracts";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("skills", () => {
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

  it("keeps skills/aboard-automations/SKILL.md identical to the embedded text", () => {
    expect(shipped("aboard-automations", "SKILL.md")).toBe(automationsSkillFile());
  });

  it("ships a folder for each skill the board installs, named after its id", () => {
    expect(SHIPPED_SKILLS.map((s) => s.id)).toEqual([BRAND.id, `${BRAND.id}-automations`]);
    for (const shippedSkill of SHIPPED_SKILLS) {
      expect(shippedSkill.file()).toContain(`name: ${shippedSkill.id}\n`);
    }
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
});
