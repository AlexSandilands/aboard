import { z } from "zod";
import { BRAND } from "../brand.ts";
import { CarriedFile } from "../carriedFile.ts";

// How a command is sent to Cortex, what comes back, and what is kept of it (docs/features/cli.md, ADR 0061).

/** `POST`: runs a command. `GET <path>/<id>`: how one that takes a while, or waits for a yes, is doing. */
export const COMMANDS_PATH = "/api/commands";
export const commandRunPath = (id: string): string => `${COMMANDS_PATH}/${encodeURIComponent(id)}`;
/** `POST CommandAnswerInput`: the owner's yes or no, from a device that can manage Cortex. */
export const commandAnswerPath = (id: string): string => `${commandRunPath(id)}/answer`;

/** `GET`: the file that a command which is done gives, as a download. Only for whoever ran it, for an hour. */
export const commandFilePath = (id: string): string => `${commandRunPath(id)}/file`;
/** `POST StartBoardUpload`: starts sending a file that a command will name by the id this answers with (`BoardUpload`). */
export const COMMAND_FILES_PATH = `${COMMANDS_PATH}/files`;
/** `PUT`: one part of it, `MOVE_PART_BYTES` long but for the last. */
export const commandFilePartPath = (id: string, index: number): string =>
  `${COMMAND_FILES_PATH}/${encodeURIComponent(id)}/parts/${index}`;

/**
 * What an agent's own run shows it by (`CommandReply.claim`), on a look at it or a fetch of its file. Agents on a computer
 * share its credential, and can list each other's requests, so an id alone never gives a new key or an exported board.
 */
export const COMMAND_CLAIM_HEADER = `x-${BRAND.id}-claim`;
const MAX_CLAIM = 60;
export const CommandClaim = z.string().min(1).max(MAX_CLAIM);
/** A run as whoever ran it goes on with it: `abcd2345.<claim>`, or its id alone where it has no claim. */
export const claimedRun = (id: string, claim: string | undefined): string => (claim ? `${id}.${claim}` : id);
/** The id and the claim in what `claimedRun` made, or in an id. */
export function claimOf(named: string): { id: string; claim: string | undefined } {
  const [id = "", ...rest] = named.trim().split(".");
  return { id, claim: rest.join(".") || undefined };
}

/** `DELETE`: a computer's command line ends its own key. */
export const CLI_KEY_PATH = "/api/cli-key";

/** How long a command waits for a yes. */
export const COMMAND_ASK_MS = 60 * 60 * 1000;
/** How many may wait at once, so nothing can bury the owner in questions. */
export const ACTIVE_COMMAND_LIMITS = { waiting: 50, waitingPerDevice: 10 } as const;
/** The longest one look at a run may wait for it to change (`?wait=<seconds>`). */
export const MAX_COMMAND_WAIT_S = 25;

/**
 * - `waiting`: for the owner's yes. Then `refused`, `expired` when nobody answered in time, or `cancelled` by who asked.
 * - `running`, then `done` or `failed`. A restart of Cortex ends what was running as `failed`.
 */
export const CommandRunState = z.enum(["waiting", "running", "done", "failed", "refused", "expired", "cancelled"]);
export type CommandRunState = z.infer<typeof CommandRunState>;

/** The longest name an agent may go by. */
export const MAX_AGENT_NAME = 60;

export const RunCommandInput = z.object({
  /** Its name in the list: `boards archive`. */
  command: z.string().min(1).max(60),
  args: z.record(z.string(), z.unknown()).default({}),
  /** The board it is for, by name or id, when that isn't the default one or its task's. */
  board: z.string().trim().min(1).max(200).optional(),
  /** The agent that asks, as the CLI knows it from its host: then an agent's rights apply, whatever key came along. */
  agent: z.string().trim().min(1).max(MAX_AGENT_NAME).optional(),
  /** False to be answered as soon as it is clear that it takes long, and not to wait for how it ends. */
  wait: z.boolean().optional(),
  /**
   * The agent passes on a yes the user gave in their conversation. Cortex decides whether it counts (ADR 0056); where it
   * doesn't, the command waits for one on the board as it would have.
   */
  saidYes: z.boolean().optional(),
  /** The files its arguments name on the caller's computer. */
  files: z.array(CarriedFile).max(10).optional(),
});
export type RunCommandInput = z.infer<typeof RunCommandInput>;

/** A text the yes is for, in full: what a skill will say, or the script an automation will run. */
export const CommandText = z.object({
  label: z.string(),
  /** What is there now, to show what changes; null for a new one. */
  before: z.string().nullable(),
  after: z.string(),
});
export type CommandText = z.infer<typeof CommandText>;

/** What a yes is asked for: read by a person who may be on a phone, so each line says one thing. */
export const CommandQuestion = z.object({
  /** "Delete the board “Old” for good?" */
  title: z.string(),
  /** What will happen, in a sentence or two. */
  body: z.string(),
  /** What it is about, each a name and a value. */
  facts: z.array(z.object({ label: z.string(), value: z.string() })).default([]),
  /** The texts it is about, which the owner reads before they answer. */
  texts: z.array(CommandText).optional(),
  /** It waits for a yes whoever asks, by what it is given. */
  always: z.boolean().optional(),
  /** What the button says: "Delete board". */
  yes: z.string(),
});
export type CommandQuestion = z.infer<typeof CommandQuestion>;

export const CommandAsker = z.object({
  /** Whether an agent's rights applied. */
  agent: z.boolean(),
  /** "claude-code on engine", or the computer's name. */
  name: z.string(),
});
export type CommandAsker = z.infer<typeof CommandAsker>;

/** A command that changed something, or would. */
export const CommandRun = z.object({
  id: z.string(),
  command: z.string(),
  /** The arguments as they were checked, long texts cut. */
  args: z.record(z.string(), z.unknown()),
  /** The board it was for; null for one about the server. */
  board: z.object({ id: z.string(), name: z.string() }).nullable(),
  by: CommandAsker,
  state: CommandRunState,
  /** Null for one that needed no yes. */
  question: CommandQuestion.nullable(),
  createdAt: z.string(),
  /** Until when it waits for a yes. */
  expiresAt: z.string().nullable(),
  answeredAt: z.string().nullable(),
  /** The device that said yes or no. */
  answeredBy: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** Why it failed. */
  error: z.string().nullable(),
});
export type CommandRun = z.infer<typeof CommandRun>;

/** What a command gave: the data, and the text made from it. */
export const CommandResult = z.object({ data: z.unknown(), text: z.string() });
export type CommandResult = z.infer<typeof CommandResult>;

/** `result` once it is done. Without a `run` it only read something, so nothing was kept of it. */
export const CommandReply = z.object({
  run: CommandRun.nullable(),
  result: CommandResult.nullable(),
  /** Only on the answer to an agent that ran a command which gives a key, a code or a file: what gets it that later. */
  claim: CommandClaim.optional(),
});
export type CommandReply = z.infer<typeof CommandReply>;

export const CommandAnswerInput = z.object({ yes: z.boolean() });
export type CommandAnswerInput = z.infer<typeof CommandAnswerInput>;

/**
 * What a runner passes on for an agent on its machine (`runCommand`, `followCommand`), and what it gets back: a refusal
 * with its code, which an ask that fails has none of. An agent's rights apply, whatever it says it is.
 */
export const MachineCommandParams = RunCommandInput.extend({ agent: z.string().trim().min(1).max(MAX_AGENT_NAME) });
export const FollowCommandParams = z.object({
  id: z.string().min(1).max(40),
  waitS: z.number().int().min(0).max(MAX_COMMAND_WAIT_S),
  claim: CommandClaim.optional(),
});
export const MachineCommandReply = z.union([
  z.object({ reply: CommandReply }),
  z.object({ refused: z.object({ code: z.string(), message: z.string() }) }),
]);
export type MachineCommandReply = z.infer<typeof MachineCommandReply>;

/** Whether nothing more will come of it. */
export const commandEnded = (state: CommandRunState): boolean => state !== "waiting" && state !== "running";
