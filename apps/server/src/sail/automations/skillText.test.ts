import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { heldSkillText, runSkillMachine } from "./skillText.ts";

const ROUTES = [{ kind: "socket" as const, deviceId: "device-1" }];

describe("a run's skill text", () => {
  it("is the text of the machine the run was sent to, for a task no machine holds", () => {
    const { services: s } = createTestHarness();
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const task = s.tasks.create({ projectId: project.id, title: "Ship it" });
    const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
    s.skills.add({ name: "review", body: "---\nname: review\n---\nThe board's rules." });
    s.skills.setChoice(engine.id, "review", { mode: "override", body: "Engine's rules." });
    const skill = { source: "global" as const, name: "review", path: "~/.claude/skills/review/SKILL.md" };
    const textFor = (sentTo: { id: string } | null) => heldSkillText(s, skill, runSkillMachine(s, { sentTo }, task.id));
    expect(textFor({ id: engine.id })).toContain("Engine's rules.");
    expect(textFor(null)).toContain("The board's rules.");
  });
});
