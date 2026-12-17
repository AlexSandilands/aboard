import { CLOUD_MCP_NAME } from "@repo/contracts";

/**
 * What an agent the user pastes a prompt into calls this board's MCP server: the name the board suggests registering
 * it under (docs/features/mcp.md#connector-names). Every page comes from a Cortex, on this computer or in the cloud.
 */
export const pastedMcpName = (): string => CLOUD_MCP_NAME;
