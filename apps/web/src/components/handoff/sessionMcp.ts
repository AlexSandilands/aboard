import { McpServerName, RUN_MCP_NAME } from "@repo/contracts";

/**
 * What a CLI session the board starts calls the board's MCP server (docs/features/mcp.md#connector-names): it runs on a
 * machine, which gives it the board's own server under RUN_MCP_NAME. `launch` is the name to send with the start, for
 * the short prompt a command line takes, when it is one the request accepts.
 */
export const SESSION_MCP: { name: string; launch: { mcpName: string } | Record<string, never> } = {
  name: RUN_MCP_NAME,
  launch: McpServerName.safeParse(RUN_MCP_NAME).success ? { mcpName: RUN_MCP_NAME } : {},
};
