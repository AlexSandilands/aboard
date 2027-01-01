import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

const SKILL = "---\nname: triage\ndescription: Triage defects\n---\nLook at each defect.";

function setup() {
  const h = createTestHarness();
  return { h, skills: h.services.skills };
}

describe("the board's skills", () => {
  it("refuses a name taken (a built-in's too, in any case), one it can't use, and a file with no name", () => {
    const { skills } = setup();
    skills.add({ body: SKILL });
    expect(() => skills.add({ body: SKILL.replace("Look", "See") })).toThrow(/already/);
    expect(() => skills.add({ name: BRAND.id.toUpperCase(), body: "x" })).toThrow(/already/);
    expect(() => skills.add({ name: "a/b", body: "x" })).toThrow(/letters/);
    expect(() => skills.add({ body: "No frontmatter" })).toThrow(/Name the skill/);
  });

  it("changes and deletes the user's, never a built-in, which changes with the app", () => {
    const { skills } = setup();
    skills.add({ body: SKILL });
    expect(skills.update("triage", "New text").body).toBe("---\nname: triage\n---\nNew text");
    expect(() => skills.update(BRAND.id, "x")).toThrow(/comes with the app/);
    expect(() => skills.remove(`${BRAND.id}-review`)).toThrow(/comes with the app/);
    skills.remove("triage");
    expect(skills.find("triage")).toBeNull();
  });
});
