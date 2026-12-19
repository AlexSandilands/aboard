import { BUILTIN_IMPROVE_SKILL_BODY, SAIL_START_PLANNED } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import {
  IMPROVE_BOARD_TOOLS,
  improveAutomations,
  improvePrompt,
  improveSkills,
  improveSkillText,
  improveTargetAllowed,
} from "./improveAutomations.ts";
import { startPlanned } from "./startPlanned.ts";

// Improve automations on Cortex sends a run to each machine that ran an opted-in automation
// (integrations/fleet/improveOnMachine.test.ts has it end to end); here, what each run is told and may keep.

describe("Improve automations", () => {
  it("is told its machine and automations, and keeps prompt suggestions to those automations only", () => {
    const prompt = improvePrompt({
      project: { id: "p1", title: "Alpha" },
      machine: { name: "desk" },
      automations: ["Triage", "Review PRs"],
      config: { lookBackDays: 7, maxSuggestions: 3, targets: "all" },
      skill: { name: "improve", text: "Rules" },
      handover: null,
    });
    expect(prompt).toContain('for the project "Alpha", on the machine "desk"');
    expect(prompt).toContain("- The automations: Triage, Review PRs.");
    expect(prompt).toContain("It lists only the Sail runs on desk");
    const allowed = (targets: "all" | "skills" | "prompts", key: string) =>
      improveTargetAllowed(targets, ["custom:a1", "review_prs"], ["triage"], key);
    expect(allowed("all", "automation:a1")).toBe(true);
    expect(allowed("all", "automation:b2")).toBe(false);
    expect(allowed("all", "skill:triage")).toBe(true);
    // A skill those automations don't run with, such as the board's review skill, isn't the run's to rewrite.
    expect(allowed("all", "skill:aboard-review")).toBe(false);
    expect(allowed("skills", "skill:other")).toBe(false);
    expect(allowed("skills", "automation:a1")).toBe(false);
    expect(allowed("prompts", "skill:triage")).toBe(false);
  });

  it("names the skills its automations run with: a custom agent automation's, a built-in's chosen one", () => {
    const { services: s } = createTestHarness({ integrations: { automations: [improveAutomations, startPlanned] } });
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    s.skills.add({ name: "triage", body: "---\nname: triage\n---\nTriage." });
    s.skills.add({ name: "build", body: "---\nname: build\n---\nBuild." });
    const custom = s.customAutomations.create({
      name: "Triage",
      trigger: { kind: "status_change", to: "in_progress" },
      action: { kind: "agent", prompt: "Triage the task", skill: "triage" },
    } as never);
    expect(improveSkills(s, project.id, [`custom:${custom.id}`, SAIL_START_PLANNED])).toEqual(["triage"]);
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, {
      mode: "on",
      config: { skill: { source: "global", name: "build", path: "~/.claude/skills/build/SKILL.md" } },
    });
    expect(improveSkills(s, project.id, [`custom:${custom.id}`, SAIL_START_PLANNED]).sort()).toEqual([
      "build",
      "triage",
    ]);
  });

  it("follows the chosen skill as the board holds it, and fails without one", () => {
    const { services: s } = createTestHarness({ integrations: { automations: [improveAutomations] } });
    expect(improveSkillText({ source: "builtin" }, s.skills).text).toBe(BUILTIN_IMPROVE_SKILL_BODY);
    s.skills.add({ name: "audit", body: "---\nname: audit\n---\nAudit well." });
    const chosen = { source: "global" as const, name: "audit", path: "~/.claude/skills/audit/SKILL.md" };
    expect(improveSkillText(chosen, s.skills).text).toContain("Audit well.");
    expect(() => improveSkillText({ ...chosen, name: "gone" }, s.skills)).toThrow("holds no skill called gone");
  });

  it("can write suggestions but can't touch tasks: no other board tool is served", () => {
    const denied = (tool: string) => !(IMPROVE_BOARD_TOOLS as readonly string[]).includes(tool);
    for (const tool of [
      "suggest_change",
      "get_editable_prompt",
      "get_session_transcript",
      "board_logbook",
      "get_task",
    ]) {
      expect(denied(tool)).toBe(false);
    }
    for (const tool of [
      "update_task",
      "move_task",
      "add_to_backlog",
      "create_task",
      "merge_task_pr",
      "set_plan",
      "link",
      "social_post",
      "social_read",
    ]) {
      expect(denied(tool)).toBe(true);
    }
  });
});
