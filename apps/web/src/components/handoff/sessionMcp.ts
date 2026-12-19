import { RUN_MCP_NAME } from "@repo/contracts";

/**
 * What a CLI session the board starts calls the board's MCP server (docs/features/mcp.md#connector-names): it runs on a
 * machine, which gives it the board's own server under RUN_MCP_NAME. The dialog renders the session's prompt with it.
 */
export const SESSION_MCP = { name: RUN_MCP_NAME };
