import { BRAND, builtinSkills } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";

const SKILL = "---\nname: triage\ndescription: Triage defects\n---\nLook at each defect.";

function setup() {
  const h = createTestHarness();
  const repos = createRepos(h.db);
  const machine = (id: string) =>
    repos.fleet.insert({
      id,
      instanceId: `instance-${id}`,
      name: id,
      prefix: id.toUpperCase(),
      prefixFixed: false,
      routes: [],
      version: null,
      protocolVersion: null,
      platform: null,
      logins: null,
      lastSeenAt: null,
      disconnectedAt: null,
      note: null,
      timeZone: null,
      replacedAt: null,
      createdAt: new Date().toISOString(),
    });
  return { h, skills: h.services.skills, machine };
}

describe("the board's skills", () => {
  it("lists the built-ins from the app, then the user's and automations' by name", () => {
    const { skills } = setup();
    skills.add({ body: SKILL });
    skills.add({ name: "alpha", body: "Plain text" });
    expect(skills.list().map((s) => [s.name, s.source])).toEqual([
      ...builtinSkills().map((s) => [s.name, "builtin"]),
      ["alpha", "user"],
      ["triage", "user"],
    ]);
    expect(skills.get("alpha").body).toBe("---\nname: alpha\n---\nPlain text");
    expect(skills.get("TRIAGE").description).toBe("Triage defects");
  });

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

  it("gives each machine every skill, as its choice says: the board's text, none, or its own", () => {
    const { skills, machine } = setup();
    machine("m1");
    machine("m2");
    skills.add({ body: SKILL });
    skills.setChoice("m1", "triage", { mode: "off" });
    skills.setChoice("m1", BRAND.id, { mode: "override", body: "My board skill" });
    const m1 = skills.forMachine("m1");
    expect(m1.map((s) => s.name)).not.toContain("triage");
    expect(m1.find((s) => s.name === BRAND.id)?.body).toBe(`---\nname: ${BRAND.id}\n---\nMy board skill`);
    expect(skills.forMachine("m2").map((s) => s.name)).toEqual([...builtinSkills().map((s) => s.name), "triage"]);
    expect(skills.forRun("m1", "triage")).toBeNull();
    expect(skills.forRun("m2", "triage")?.body).toBe(SKILL);
    expect(skills.forRun("m2", "not-held")).toBeNull();

    skills.setChoice("m1", "triage", { mode: "default" });
    expect(skills.choices("m1").map((c) => [c.name, c.mode])).toEqual([[BRAND.id, "override"]]);
    expect(() => skills.setChoice("gone", "triage", { mode: "off" })).toThrow(/No machine/);
    // A skill deleted takes every machine's choice for it along.
    skills.setChoice("m2", "triage", { mode: "off" });
    skills.remove("triage");
    expect(skills.choices("m2")).toEqual([]);
  });

  it("says skills.changed when a skill or a machine's choice changes", () => {
    const { h, skills, machine } = setup();
    machine("m1");
    const before = h.events.length;
    skills.add({ body: SKILL });
    skills.setChoice("m1", "triage", { mode: "off" });
    expect(h.events.slice(before).filter((e) => e.type === "skills.changed")).toHaveLength(2);
  });

  it("keeps an automation's skill for it, replaces it in place when the automation brings it again, and keeps it once the automation is gone", () => {
    const { skills } = setup();
    expect(skills.keepFromAutomation({ name: "triage", body: SKILL }, "a1")).toEqual({
      name: "triage",
      renamed: false,
    });
    expect(skills.keepFromAutomation({ name: "triage", body: "v2" }, "a1")).toEqual({
      name: "triage",
      renamed: false,
    });
    expect(skills.get("triage")).toMatchObject({
      source: "automation",
      automationId: "a1",
      body: "---\nname: triage\n---\nv2",
    });
    // Another automation's text under the name is kept apart.
    expect(skills.keepFromAutomation({ name: "triage", body: "other" }, "a2")).toEqual({
      name: "triage-2",
      renamed: true,
    });
    skills.forgetAutomation("a1");
    expect(skills.get("triage")).toMatchObject({ source: "automation", automationId: null });
  });
});
