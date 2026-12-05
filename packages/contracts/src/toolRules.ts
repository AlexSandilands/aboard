import { z } from "zod";

// Tool rules shared by custom automations and ticket systems' import tools. Kept apart from both so the settings
// schema can use them without importing customAutomations.ts, which imports schemas.ts.

/** The longest tool rule. */
export const CUSTOM_TOOL_MAX = 200;

/**
 * A tool an agent is allowed to call without asking, as Claude Code's `--allowedTools` takes it: a whole MCP
 * server (`mcp__issue-tracker`), one of its tools (`mcp__issue-tracker__search_jira`, or `mcp__issue-tracker__search_*`), or a
 * built-in tool with an optional specifier (`Skill(name)`). A `*` is only allowed in the tool part of
 * an MCP rule: Claude Code skips one in the server part.
 */
const MCP_TOOL_RULE = /^mcp__[A-Za-z0-9_-]+(?:__[A-Za-z0-9_*-]+)?$/;

/**
 * The built-in tools a rule may name. Not the shell tools (Bash, PowerShell, ...): the push and merge deny rules are
 * `Bash(...)` patterns, so allowing another shell tool would sidestep them, and an edit run already has Bash.
 */
export const CUSTOM_BUILT_IN_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "Task",
  "Agent",
  "Skill",
] as const;
const BUILT_IN_TOOL_RULE = new RegExp(`^(?:${CUSTOM_BUILT_IN_TOOLS.join("|")})(?:\\([^()\\r\\n]+\\))?$`);

export const CustomToolRule = z
  .string()
  .trim()
  .max(CUSTOM_TOOL_MAX)
  .refine(
    (rule) => MCP_TOOL_RULE.test(rule) || BUILT_IN_TOOL_RULE.test(rule),
    "Use mcp__<server>, mcp__<server>__<tool> or a built-in tool such as WebFetch (not Bash or another shell)",
  );

/** An MCP tool rule read as its parts: the server, and the tool (null for the whole server), which may hold a `*`. */
export interface McpRule {
  server: string;
  tool: string | null;
}

/**
 * The server and tool a rule names (`mcp__jira` → jira and every tool; `mcp__jira__get_issue` → jira, get_issue), or
 * null for a built-in tool's rule (`WebFetch`). The stored form already is server plus tool, so nothing the user
 * typed is rewritten for another CLI: each driver reads the parts and names them its own way.
 */
export function mcpRuleOf(rule: string): McpRule | null {
  const match = /^mcp__([A-Za-z0-9_-]+?)(?:__([A-Za-z0-9_*-]+))?$/.exec(rule.trim());
  return match ? { server: match[1]!, tool: match[2] ?? null } : null;
}

/** Whether a rule names one tool by its whole name, with no `*`. */
export const namesOneTool = (rule: McpRule): rule is McpRule & { tool: string } =>
  rule.tool !== null && !rule.tool.includes("*");

/** The user's own MCP servers the rules name, in order, without the board's own (which every run gets its own way). */
export function userMcpServers(rules: readonly string[] | undefined, boardServer: string): string[] {
  const servers = (rules ?? []).flatMap((rule) => mcpRuleOf(rule)?.server ?? []);
  return [...new Set(servers.filter((server) => server !== boardServer))];
}
