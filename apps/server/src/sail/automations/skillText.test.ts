import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { heldSkillText } from "./skillText.ts";

describe("a run's skill text", () => {
  it("is the board's, off too, and null for a built-in and one the board doesn't hold", () => {
    const { services: s } = createTestHarness();
    s.skills.add({ name: "review", body: "---\nname: review\n---\nThe board's rules." });
    const skill = (name: string) => ({ source: "global" as const, name, path: `~/.claude/skills/${name}/SKILL.md` });
    expect(heldSkillText(s, skill("review"))).toBe("The board's rules.");
    s.skills.setOn("review", false);
    expect(heldSkillText(s, skill("review"))).toBe("The board's rules.");
    expect(heldSkillText(s, skill("own"))).toBeNull();
    expect(heldSkillText(s, { source: "builtin" })).toBeNull();
  });
});
