import type { AppSettings, MachineJobError, UpdateSettingsInput } from "@repo/contracts";
import { MachineWaitError, RunAbandonedError, SAYS_LOST_LAUNCH, WorktreeHeadError } from "../../sail/types.ts";
import { messageOf } from "../../integrations/util.ts";

// What both ends of a machine's work agree on (docs/features/fleet.md#work-on-the-machine): the board's settings a
// machine is sent, the names of the updates that carry a run's session and thread, and how a job's error travels.

/**
 * The board's settings a machine works by, since its own were never set by anyone: whether a move to Review opens a
 * round, how many rounds, the board's reviewer, and which model each operation runs on. Everything
 * about the machine itself (its name, its terminal) stays its own; where its CLIs are is set for it alone (`cliPaths`),
 * and a CLI the board never set a path for keeps the one it has.
 */
export const MACHINE_SETTING_KEYS = [
  "autoReview",
  "reviewMaxRounds",
  "headlessReviewEnabled",
  "reviewSkill",
  "operationModels",
  "modelTiers",
  "modelProfiles",
  "providers",
  "ticketSystems",
  // Whether its agents are shown the tools that start and message threads. Cortex decides on each call all the same.
  "agentT3Threads",
] as const satisfies ReadonlyArray<keyof AppSettings & keyof UpdateSettingsInput>;

/**
 * What a board sends a machine of its settings. Only a built-in review skill goes: every review prompt is written on
 * Cortex with the chosen skill's text in it (`briefSkillFor` in services/reviews.ts, `heldSkillText` in Sail), so a
 * machine reads none of its own by that setting.
 */
export function machineSettingsOf(settings: AppSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of MACHINE_SETTING_KEYS) {
    if (key === "reviewSkill" && settings.reviewSkill.source !== "builtin") continue;
    // Which providers are on is the board's; where each CLI is goes to each machine on its own (`cliPaths`).
    if (key === "providers") {
      out[key] = settings.providers.map(({ id, enabled }) => ({ id, enabled }));
      continue;
    }
    out[key] = settings[key];
  }
  return out;
}

/** The update of a `project-run` job that carries its agent's session, for the server to link on the run's task. */
export const SESSION_UPDATE = "agentSession";
/** The same for the T3 Code thread a run of a carried task started here. */
export const THREAD_UPDATE = "t3Thread";

/** An error as it travels: the ones a board's automations branch on keep what they carry. */
export function jobError(error: unknown): MachineJobError {
  if (error instanceof WorktreeHeadError) {
    return { message: error.message, name: error.name, head: error.head, moved: error.moved };
  }
  return {
    message: messageOf(error),
    ...(error instanceof Error ? { name: error.name } : {}),
    ...(error instanceof RunAbandonedError && error.giveBack && !error.mayHaveLaunched ? { liveAgent: true } : {}),
  };
}

/** The error a job failed with, as the board's code throws it. */
export function reviveJobError(error: MachineJobError | undefined): Error {
  if (error?.name === "WorktreeHeadError" && error.head !== undefined) {
    return new WorktreeHeadError(error.message, error.head, error.moved ?? false);
  }
  // The run was stopped there on purpose (fleet.md#stopping-a-running-task): not a failure.
  if (error?.name === "RunAbandonedError") {
    const abandoned = new RunAbandonedError(error.message, { giveBack: error.liveAgent === true });
    // A machine on an earlier version sends `liveAgent` even then, and tells of the lost answer only in its words.
    abandoned.mayHaveLaunched = SAYS_LOST_LAUNCH.test(error.message);
    return abandoned;
  }
  // Waiting for the machine (another run busy in a project's plain folder): the task waits for a later pass.
  if (error?.name === "MachineWaitError") return new MachineWaitError(error.message);
  return new Error(error?.message ?? "The machine's job failed");
}
