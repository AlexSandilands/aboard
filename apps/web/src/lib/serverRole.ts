import { boardMcpName, Health, type ServerRole } from "@repo/contracts";

// Which kind of server this page came from: the board on the user's computer, or one in the cloud
// (docs/features/cortex.md). It can't change while the page is open, so it is asked once.

let known: ServerRole | null = null;
let asking: Promise<ServerRole> | null = null;

/** The server's role. `/api/health` needs no credential, so this also answers a browser that isn't signed in. */
export function loadServerRole(): Promise<ServerRole> {
  asking ??= (async () => {
    const res = await fetch("/api/health");
    const health = Health.parse(await res.json());
    known = health.role;
    return health.role;
  })().catch((error: unknown) => {
    asking = null;
    throw error;
  });
  return asking;
}

/** Whether the page is known to come from a cloud server. False until `loadServerRole` has answered. */
export const servedFromCloud = (): boolean => known === "cortex";

/**
 * What an agent the user pastes a prompt into calls this board's MCP server: the name the board suggests registering
 * it under (docs/features/mcp.md#connector-names).
 */
export const pastedMcpName = (): string => boardMcpName(servedFromCloud());
