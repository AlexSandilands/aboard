import { SAIL_START_PLANNED } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { IMPROVE_BOARD_TOOLS, improveAutomations, improveTargetAllowed, improveTexts } from "./improveAutomations.ts";
import { startPlanned } from "./startPlanned.ts";

// Dream on Cortex sends a run to each machine that ran an opted-in automation
// (fleet/improveOnMachine.test.ts has it end to end); here, what each run is told and may keep.

describe("Dream", () => {
  it("is given, and may suggest changes to, only its own automations' prompts and skills", () => {
    const { services: s } = createTestHarness({ integrations: { automations: [improveAutomations, startPlanned] } });
    s.skills.add({ name: "triage", body: "---\nname: triage\n---\nTriage well." });
    s.skills.add({ name: "private", body: "---\nname: private\n---\nKeep this to yourself." });
    const make = (name: string, prompt: string, skill?: string) =>
      s.customAutomations.create({
        name,
        trigger: { kind: "status_change", to: "in_progress" },
        action: { kind: "agent", prompt, skill },
      } as never).id;
    const triage = make("Triage", "Triage the task", "triage");
    const other = make("Other", "Leave me alone", "private");
    const allowed = (key: string, targets: "all" | "skills" | "prompts" = "all") =>
      improveTargetAllowed(targets, [`custom:${triage}`, "review_prs"], ["triage"], key);

    const texts = improveTexts(s.suggestions, allowed);
    expect(texts.map(({ key }) => key).sort()).toEqual([`automation:${triage}`, "skill:triage"]);
    expect(texts.find(({ key }) => key === "skill:triage")!.text).toContain("Triage well.");

    expect(allowed(`automation:${other}`)).toBe(false);
    expect(allowed("skill:private")).toBe(false);
    // A skill those automations don't run with, such as the board's review skill, isn't the run's to rewrite.
    expect(allowed("skill:aboard-review")).toBe(false);
    // And only the kind the user lets it change.
    expect([allowed(`automation:${triage}`, "skills"), allowed("skill:triage", "skills")]).toEqual([false, true]);
    expect([allowed(`automation:${triage}`, "prompts"), allowed("skill:triage", "prompts")]).toEqual([true, false]);
  });

  it("keeps the settings, opt-ins and history a board saved as Improve automations", () => {
    const { services: s } = createTestHarness({ integrations: { automations: [improveAutomations, startPlanned] } });
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    s.sail.setScope("project", project.id, "improve_automations", { mode: "on", config: { weekday: "3" } });
    s.sail.setImprove(SAIL_START_PLANNED, true);
    const run = s.sail.record({
      automation: "improve_automations",
      candidate: { dedupeKey: "improve:p:m:2026-01-05T07:00", summary: "audit Alpha", projectId: project.id },
      dryRun: false,
    })!;
    s.sail.finish(run.id, { summary: "Audited Alpha" });
    expect(s.sail.automations().find((a) => a.key === "improve_automations")!.title).toBe("Dream");
    expect(s.sail.scope("project", project.id).find((e) => e.automation === "improve_automations")).toMatchObject({
      mode: "on",
      effectiveConfig: { weekday: "3", maxSuggestions: 3, lookBackDays: 7 },
    });
    expect(s.sail.improveOptIns()).toEqual([SAIL_START_PLANNED]);
    expect(s.sail.history({ automation: "improve_automations", limit: 5 }).runs).toMatchObject([
      { summary: "Audited Alpha" },
    ]);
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
