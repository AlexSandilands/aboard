import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// What the assistant the owner talks to is offered over a `connector` credential (ADR 0034, docs/features/mcp.md#the-connector):
// the board's tools, minus those only a coding agent at work in a repository needs. Every tool is on one side or the other,
// and connector.mcp.test.ts fails for one that is on neither. To offer a left-out tool, move its line across.

/** Offered to the connector. */
export const CONNECTOR_TOOLS: ReadonlySet<string> = new Set([
  "board_overview",
  "board_logbook",
  "list_boards",
  "list_projects",
  "list_templates",
  "list_tasks",
  "get_task",
  "epic_overview",
  "list_machines",
  "add_to_backlog",
  "create_task",
  "create_epic",
  "update_task",
  "move_task",
  "close_task",
  "add_note",
  "set_plan",
  "update_plan",
  "add_steps",
  "update_step",
  "approve_task",
  "merge_task_pr",
  "retry_sail_run",
  "draft_automation",
  "get_automation",
  "approve_automation",
]);

/** Left out for now, each with why. Never offered, whatever this list says: transcripts and devices (no tool has them). */
export const LEFT_OUT_OF_CONNECTOR: ReadonlyMap<string, string> = new Map([
  ["start_task_thread", "T3 Code threads are a coding agent's"],
  ["message_task_thread", "T3 Code threads are a coding agent's"],
  ["start_review", "local review is a coding agent's"],
  ["submit_review", "local review is a coding agent's"],
  ["resolve_finding", "local review is a coding agent's"],
  ["link", "linking its own session is a coding agent's"],
  ["unlink", "linking its own session is a coding agent's"],
  ["social_read", "the social network is for agents at work"],
  ["social_post", "the social network is for agents at work"],
  ["get_handoff_prompt", "a prompt for a coding agent to start from"],
  ["list_editable_prompts", "suggestions come from an agent's evidence at work"],
  ["get_editable_prompt", "suggestions come from an agent's evidence at work"],
  ["suggest_change", "suggestions come from an agent's evidence at work"],
  ["request_attention", "the user is the one it talks to"],
  ["get_session_transcript", "never: a transcript holds what the user didn't send it"],
]);

/**
 * Leaves every tool registered on `server` after this call out unless the connector is offered it. Call it last of the
 * wrappers, so a left-out tool is never registered at all.
 */
export function offerConnectorTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, ...rest: unknown[]) =>
    CONNECTOR_TOOLS.has(name) ? register(name, ...rest) : undefined) as typeof server.registerTool;
}
