import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

const SKILL = "---\nname: triage\ndescription: Triage defects\n---\nLook at each defect.";

const setup = () => ({ skills: createTestHarness().services.skills });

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

  it("keeps the skill an automation brings apart from the user's, and replaces only the automation's own", () => {
    const { skills } = setup();
    skills.add({ body: SKILL });
    const theirs = { name: "triage-2", renamed: true };
    expect(skills.keepFromAutomation({ name: "triage", body: "v1" }, "a1")).toEqual(theirs);
    expect(skills.keepFromAutomation({ name: "triage", body: "v2" }, "a1")).toEqual(theirs);
    expect(skills.keepFromAutomation({ name: "triage", body: "other" }, "a2").name).toBe("triage-3");
    const bodies = ["triage", "triage-2", "triage-3"].map((name) => skills.get(name).body);
    expect(bodies).toEqual([SKILL, "---\nname: triage-2\n---\nv2", "---\nname: triage-3\n---\nother"]);
  });
});
