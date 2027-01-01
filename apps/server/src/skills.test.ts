import {
  BRAND,
  checkAutomationDraft,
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
  // That the files are what contracts holds is a check of its own (scripts/check-copies.ts and embed-board-skill.ts).
  const shipped = (folder: string, name: string) =>
    readFileSync(new URL(`../../../skills/${folder}/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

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
