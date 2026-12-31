import { COMMANDS, COMMAND_TOOLS, commandNamed, LOG_LINES_KEPT } from "@repo/contracts";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { CONNECTOR_TOOLS, LEFT_OUT_OF_CONNECTOR } from "../mcp/connectorTools.ts";
import { ACTIONS } from "./actions/index.ts";

/**
 * The MCP tools with no command behind them yet. #611 gives each one and empties this. Never add one: a new tool is an
 * entry in the list of commands (contracts' commands/).
 */
const NO_COMMAND_YET: ReadonlySet<string> = new Set([
  "add_note",
  "add_steps",
  "add_to_backlog",
  "approve_automation",
  "approve_task",
  "board_logbook",
  "board_overview",
  "close_task",
  "create_epic",
  "create_task",
  "draft_automation",
  "epic_overview",
  "get_automation",
  "get_editable_prompt",
  "get_handoff_prompt",
  "get_session_transcript",
  "get_task_image",
  "link",
  "list_boards",
  "list_editable_prompts",
  "list_machines",
  "list_projects",
  "list_tasks",
  "merge_task_pr",
  "message_task_thread",
  "move_task",
  "request_attention",
  "resolve_finding",
  "retry_sail_run",
  "set_plan",
  "social_post",
  "social_read",
  "start_review",
  "start_task_thread",
  "stop_task",
  "submit_review",
  "suggest_change",
  "unlink",
  "update_plan",
  "update_task",
]);

describe("the list of commands", () => {
  // Every tool there is is in one of the connector's two lists: connector.mcp.test.ts holds it to that.
  const tools = [...CONNECTOR_TOOLS, ...LEFT_OUT_OF_CONNECTOR.keys()];

  it("has a command behind every MCP tool, but those still to come", () => {
    expect(tools.filter((tool) => !COMMAND_TOOLS.includes(tool) && !NO_COMMAND_YET.has(tool))).toEqual([]);
    expect([...NO_COMMAND_YET].filter((tool) => COMMAND_TOOLS.includes(tool) || !tools.includes(tool))).toEqual([]);
  });

  it("has an action for each command Cortex runs, and none for another", () => {
    const cortex = COMMANDS.filter((c) => c.runs === "cortex").map((c) => c.name);
    expect([...ACTIONS.keys()].toSorted()).toEqual(cortex.toSorted());
  });

  it("asks a question for each command that can wait for a yes", () => {
    const silent = COMMANDS.filter((c) => c.right !== "anyone" && !ACTIONS.get(c.name)?.ask);
    expect(silent.map((c) => c.name)).toEqual([]);
  });

  const all = COMMANDS.map((command) => [command.name, command] as const);

  it.each(all.filter(([, c]) => c.right !== "anyone"))(
    "holds %s, which can wait for a yes, to the record, on Cortex, and offers it as no tool",
    (_name, command) => {
      expect(command).toMatchObject({ runs: "cortex", changes: true, mcp: null });
      // A yes runs what was asked an hour ago, and files aren't kept that long.
      expect(Object.values(command.flags ?? {}).some((flag) => flag?.files)).toBe(false);
    },
  );

  it("names each command once", () => {
    expect(new Set(COMMANDS.map((c) => c.name)).size).toBe(COMMANDS.length);
    expect(commandNamed("logs")?.details).toContain(String(LOG_LINES_KEPT));
  });

  it.each(all)("has a text and its arguments right for %s", (_name, command) => {
    const known = Object.keys(command.input);
    expect(known).toEqual(expect.arrayContaining([...(command.positionals ?? [])]));
    expect(known).toEqual(expect.arrayContaining(Object.keys(command.flags ?? {})));
    expect(command.board === "task" ? known : ["task"]).toContain("task");
    const { properties = {} } = z.toJSONSchema(z.object(command.input), { io: "input" });
    expect(Object.keys(properties)).toEqual(known);
    expect(command.summary).toMatch(/^[A-Z].*[^.]$/);
  });
});
