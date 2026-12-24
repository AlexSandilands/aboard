import { z } from "zod";
import { defineMachineOperation } from "../fleet/machineOperations.ts";
import { AgentHarness } from "./agentSessions.ts";
import { ProviderId } from "./providers.ts";

// Board access (docs/features/mcp.md#board-access): the board's MCP server in a provider's own config on a machine, so
// the sessions the user starts themselves can use the board. Cortex asks the machine, which runs the provider's own
// `mcp add` there. T3 Code has none: its threads use the access of the agent they run.

/** An entry in a provider's MCP config: its name there, and the address it points at. */
export const BoardMcpEntry = z.object({ name: z.string().min(1), url: z.string().min(1) });
export type BoardMcpEntry = z.infer<typeof BoardMcpEntry>;

/**
 * `board.access`: puts the machine's own MCP address into one provider, or takes out an entry Cortex put there. The
 * machine knows its address and its CLIs, so neither is sent.
 */
export const BOARD_ACCESS_OPERATION = defineMachineOperation({
  id: "board.access",
  scopes: ["machine"],
  args: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("connect"),
      provider: AgentHarness,
      /** What Cortex added there before, which is replaced when its address is an old one. */
      ours: BoardMcpEntry.nullable().default(null),
    }),
    z.object({ action: z.literal("disconnect"), provider: AgentHarness, entry: BoardMcpEntry }),
  ]),
  timeoutMs: 90_000,
});

export const BoardConnectResult = z.object({
  /** The entry the provider has for the board now. */
  entry: BoardMcpEntry,
  /** False when one was there already, which the machine left as it was. */
  added: z.boolean(),
});
export type BoardConnectResult = z.infer<typeof BoardConnectResult>;

export const BoardDisconnectResult = z.object({
  /** False when the entry was gone, or the user has pointed it elsewhere since. */
  removed: z.boolean(),
});
export type BoardDisconnectResult = z.infer<typeof BoardDisconnectResult>;

/**
 * How one provider on one machine stands for board access. `absent`: the provider isn't installed there, or the machine
 * hasn't said yet.
 */
export const BoardAccessState = z.enum(["connected", "connecting", "failed", "not-connected", "absent"]);
export type BoardAccessState = z.infer<typeof BoardAccessState>;

export const ProviderBoardAccess = z.object({
  provider: ProviderId,
  state: BoardAccessState,
  /** What the provider's command said when it failed. */
  error: z.string().nullable(),
  /** The command that does it by hand; null until the machine has said what its address is. */
  command: z.string().nullable(),
});
export type ProviderBoardAccess = z.infer<typeof ProviderBoardAccess>;

/** One machine in `GET /api/fleet/board-access`: every offered provider that has an MCP config of its own. */
export const MachineBoardAccess = z.object({
  machineId: z.string(),
  /** It runs a version from before this: Connect is refused there until it is updated. */
  needsUpdate: z.boolean(),
  providers: z.array(ProviderBoardAccess),
});
export type MachineBoardAccess = z.infer<typeof MachineBoardAccess>;
