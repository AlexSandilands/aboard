import { z } from "zod";
import { BRAND } from "./brand.ts";

// What agent apps call the board's MCP server (docs/features/mcp.md#connector-names). One name per server, not per
// board: a call names its board (ADR 0033). A dash, not a space: not every agent's `mcp add` takes one.

/** The boards on this computer, as the board suggests registering them. Older registrations under `BRAND.id` still work. */
export const LOCAL_MCP_NAME = `${BRAND.id}-local`;

/**
 * A cloud server's boards: not the name the board on this computer goes by there, as an app can have both.
 */
export const CLOUD_MCP_NAME = "cortex";

/**
 * The name the board gives its own server in the runs and sessions it starts, over the user's entry of that name; one
 * of theirs for the same board under another name is switched off there, so a run has exactly one board. Tool rules
 * (`mcp__<name>__get_task`) name it, so it stays what it always was.
 */
export const RUN_MCP_NAME = BRAND.id;

/** The name to register a server's boards under: Cortex's, or this computer's. */
export const boardMcpName = (inCloud: boolean): string => (inCloud ? CLOUD_MCP_NAME : LOCAL_MCP_NAME);

/** "on the `aboard-local` MCP server", for prompts: `name` is what the agent reading it calls the board. */
export const onBoardServer = (name: string): string => `on the ${name} MCP server`;

/**
 * What the user's own agent in a CLI calls the board's server: the name of their entry for it, which the provider check
 * finds by address, else the name the board suggests. For prompts that run on the user's setup: a session the board
 * starts on this computer, a T3 Code thread.
 */
export const userMcpName = (
  status:
    | { providers: ReadonlyArray<{ id: string; mcp: { registered: boolean; name: string | null } | null }> }
    | null
    | undefined,
  harness: string | null,
  inCloud: boolean,
): string => {
  const mcp = harness ? status?.providers.find((p) => p.id === harness)?.mcp : null;
  return mcp?.registered && mcp.name ? mcp.name : boardMcpName(inCloud);
};

/**
 * An MCP server's name as a launch passes it on, for the short prompt a command line takes: letters, digits, `.`, `_`
 * and `-` only, so it is safe on any shell.
 */
export const McpServerName = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "Not an MCP server name");
