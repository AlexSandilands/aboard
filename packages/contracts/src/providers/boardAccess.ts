import { z } from "zod";
import { defineMachineOperation } from "../fleet/machineOperations.ts";
import { AgentHarness } from "./agentSessions.ts";
import { ProviderId, type ProviderMcpStatus, PROVIDERS, type ProvidersStatus } from "./providers.ts";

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
  /**
   * The provider's entry for the board, when it is Cortex's: added now, or still exactly what it added before. Null when
   * it is the user's, of which nothing is sent: its address can carry a token.
   */
  ours: BoardMcpEntry.nullable(),
});
export type BoardConnectResult = z.infer<typeof BoardConnectResult>;

export const BoardDisconnectResult = z.object({
  /** False when the entry was gone, or the user has pointed it elsewhere since. */
  removed: z.boolean(),
});
export type BoardDisconnectResult = z.infer<typeof BoardDisconnectResult>;

/**
 * What a provider that has the board switched off in its own config is told: neither Connect nor a run changes that.
 */
export const boardSwitchedOff = (provider: AgentHarness, name: string): string => {
  const how =
    provider === "codex"
      ? "enabled = false in config.toml"
      : provider === "antigravity"
        ? '"disabled": true in mcp_config.json'
        : "its own config";
  return `${PROVIDERS[provider].label} has the board as "${name}", but it's switched off there (${how}). Switch it on there, or remove it and connect again.`;
};

/**
 * How one provider on one machine stands for board access. `absent`: the provider isn't installed there, or the machine
 * hasn't said yet.
 */
export const BoardAccessState = z.enum(["connected", "connecting", "failed", "not-connected", "absent"]);
export type BoardAccessState = z.infer<typeof BoardAccessState>;

/**
 * What a switched-on provider can need from the user on a connected machine: its CLI is there and doesn't work (`cli`), it
 * is signed out (`login`), or its sessions can't reach the board (`board`). Settings' dots and the Providers page both go
 * by it. An offline machine and a CLI that isn't installed are nothing to put right.
 */
export const ProviderAttention = z.enum(["cli", "login", "board"]);
export type ProviderAttention = z.infer<typeof ProviderAttention>;

export const ProviderBoardAccess = z.object({
  provider: ProviderId,
  state: BoardAccessState,
  /** What the board's entry is called there; null when it isn't connected, or the machine hasn't said. */
  name: z.string().nullable(),
  /** What the provider's command said when it failed, or why the board that is there doesn't count (boardSwitchedOff). */
  error: z.string().nullable(),
  /**
   * The command that does it by hand, under a name that is free there; null until the machine has said what its address
   * is, and where a command isn't what puts it right.
   */
  command: z.string().nullable(),
  /** The machine didn't say which names are taken (an older version, or a config it can't read), so `command`'s may be. */
  nameUnchecked: z.boolean(),
  /** Everything wrong with it, what to put right first in front. */
  attention: z.array(ProviderAttention),
  /** Those of `attention` the user chose Don't remind me for: they light no dot, and hide none of the others. */
  quiet: z.array(ProviderAttention),
});
export type ProviderBoardAccess = z.infer<typeof ProviderBoardAccess>;

/** What to remind the user of in a provider on a machine: the first trouble they didn't silence. */
export const remindsOf = ({
  attention,
  quiet,
}: Pick<ProviderBoardAccess, "attention" | "quiet">): ProviderAttention | null =>
  attention.find((trouble) => !quiet.includes(trouble)) ?? null;

/** `PATCH /api/fleet/:id/providers/:provider/board`: Don't remind me of one trouble, and taking that back. */
export const QuietProviderInput = z.object({ trouble: ProviderAttention, quiet: z.boolean() });
export type QuietProviderInput = z.infer<typeof QuietProviderInput>;

/** Why T3 Code threads can't start on a machine that can take work, and which page puts it right. */
export const ThreadsBlocked = z.object({
  /** To follow "T3 Code threads can't start there: ", with no full stop. */
  why: z.string(),
  fix: z.enum(["providers", "t3"]),
});
export type ThreadsBlocked = z.infer<typeof ThreadsBlocked>;

/** Whether a provider's entry for the board holds wherever it runs: one for a single project is no access anywhere else. */
export const reachesBoard = (mcp: Pick<ProviderMcpStatus, "registered" | "scope"> | null | undefined): boolean =>
  mcp?.registered === true && mcp.scope !== "local" && mcp.scope !== "project";

/** Whether an agent in a T3 Code thread on a machine could reach the board. Which CLI it runs isn't known, so any counts. */
export const someAgentOnBoard = (status: Pick<ProvidersStatus, "providers">): boolean =>
  status.providers.some((p) => p.cli?.found && reachesBoard(p.mcp));

/** One machine in `GET /api/fleet/board-access`: every offered provider that has an MCP config of its own. */
export const MachineBoardAccess = z.object({
  machineId: z.string(),
  machineName: z.string(),
  /** It runs a version from before this: Connect is refused there until it is updated. */
  needsUpdate: z.boolean(),
  providers: z.array(ProviderBoardAccess),
  /** Null where they can, while the machine is away or hasn't said, and while the T3 Code provider is off. */
  threadsBlocked: ThreadsBlocked.nullable(),
});
export type MachineBoardAccess = z.infer<typeof MachineBoardAccess>;
