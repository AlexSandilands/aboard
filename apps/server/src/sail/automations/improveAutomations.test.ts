import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { IMPROVE_BOARD_TOOLS, SAIL_IMPROVE, improveAutomations } from "./improveAutomations.ts";

// Improve automations runs an agent over the board's own history, and neither server role runs it: a Cortex has no
// agent of its own and sends it to no machine (placement.ts' runsFromCloud), and a runner's engine doesn't load it.

describe("Improve automations", () => {
  it("can't be switched on on a Cortex, which runs no agent of its own", () => {
    const { services: s } = createTestHarness({ integrations: { automations: [improveAutomations] } });
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    expect(() => s.sail.setScope("project", project.id, SAIL_IMPROVE, { mode: "on" })).toThrow(
      '"Improve automations" needs a runner',
    );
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
