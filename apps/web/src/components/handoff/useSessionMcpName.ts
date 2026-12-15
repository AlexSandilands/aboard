import { McpServerName, RUN_MCP_NAME, userMcpName, type AgentHarness } from "@repo/contracts";
import { useInCloud, useProviders } from "~/state/queries";

/**
 * What a CLI session the board starts calls the board's MCP server (docs/features/mcp.md#connector-names): on a
 * machine it is given the board's own server under RUN_MCP_NAME; on this computer it runs on the user's own setup,
 * where the provider check found their entry for the board by its address. `launch` is the name to send with the
 * start, for the short prompt a command line takes, when it is one the request accepts.
 */
export function useSessionMcpName(
  harness: AgentHarness,
  onMachine: boolean,
): { name: string; launch: { mcpName: string } | Record<string, never> } {
  const inCloud = useInCloud();
  const providers = useProviders(!inCloud && !onMachine);
  const name = inCloud || onMachine ? RUN_MCP_NAME : userMcpName(providers.data, harness, false);
  return { name, launch: McpServerName.safeParse(name).success ? { mcpName: name } : {} };
}
