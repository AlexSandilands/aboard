import { z } from "zod";
import { AgentHarness } from "./providers/agentSessions.ts";
import { defineMachineOperation } from "./fleet/machineOperations.ts";
import { TokenUsage, UsageHarness, UsageSource } from "./usage.ts";

// Activity reports (docs/features/stats.md#commits, token-usage.md#on-a-connected-machine): Cortex has no folders and
// reads no session files, so each machine says what was made in its checkout of a project and what its agents used,
// and Cortex stores that for Stats and the task panels.

/** How often Cortex reads each machine's activity in each project it has a checkout of. */
export const ACTIVITY_READ_INTERVAL_MS = 60 * 60_000;
/** Opening Stats reads again a machine and project whose last read is older than this. */
export const ACTIVITY_STALE_MS = 15 * 60_000;

/** The most sessions, and the most threads, one read asks about (and a thread's sessions it answers). */
export const ACTIVITY_LINKS_MAX = 5000;
/** The most commits one read answers: a first read goes back as far as the reflogs do. */
export const ACTIVITY_COMMITS_MAX = 50_000;
/** The most rows one session's usage has: a file, a local day and a model each. */
export const ACTIVITY_ROWS_MAX = 20_000;

/** A session Cortex knows ran on the machine, by the link a task has to it. */
export const ActivitySession = z.object({
  harness: AgentHarness,
  sessionId: z.string().min(1).max(200),
  /** Where it ran there, which finds its files sooner; null when the link didn't say. */
  cwd: z.string().max(4096).nullable(),
  taskId: z.string().min(1),
});
export type ActivitySession = z.infer<typeof ActivitySession>;

/** A T3 Code thread in the machine's own T3 Code, by the link a task has to it. */
export const ActivityThread = z.object({
  threadId: z.string().min(1).max(200),
  taskId: z.string().min(1),
});
export type ActivityThread = z.infer<typeof ActivityThread>;

export const ACTIVITY_READ_OPERATION = defineMachineOperation({
  id: "activity.read",
  whileUpdating: true,
  scopes: ["project"],
  args: z.object({
    /**
     * Where the last read stopped, as the machine's own clock said it (`readTo` of the read before); null reads all
     * the reflogs and sessions hold.
     */
    since: z.iso.datetime().nullable(),
    /** The board's branch names in the project, each with the task it is for. */
    branches: z.record(z.string().min(1).max(250), z.string().min(1)).default({}),
    sessions: z.array(ActivitySession).max(ACTIVITY_LINKS_MAX).default([]),
    threads: z.array(ActivityThread).max(ACTIVITY_LINKS_MAX).default([]),
  }),
  timeoutMs: 5 * 60_000,
});

/** A commit made in the machine's checkout: the reflog of a local branch has a commit or cherry-pick entry for it. */
export const ActivityCommit = z.object({
  hash: z.string().regex(/^[0-9a-f]{40,64}$/),
  /** `git patch-id --stable` of its diff, the same for a commit rebased or picked elsewhere; its hash when empty. */
  patchId: z.string().regex(/^[0-9a-f]{40,64}$/),
  /** Its author time, ISO. */
  authoredAt: z.iso.datetime({ offset: true }),
  branch: z.string(),
  /** The task whose branch it was made on, from the board's `branches`; null for another branch. */
  taskId: z.string().nullable(),
  subject: z.string().max(500),
  /** An amend: the commit it took the place of, which no longer counts. */
  replaces: z.string().nullable(),
});
export type ActivityCommit = z.infer<typeof ActivityCommit>;

/** One bucket of a session's tokens as the machine stores it: one source file, one local day, one model. */
export const ActivityUsageRow = z.object({
  harness: UsageHarness,
  sessionId: z.string().min(1),
  sourceFile: z.string(),
  /** YYYY-MM-DD, the machine's local day. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  model: z.string(),
  source: UsageSource,
  /** A run's: what it was for (an automation's id, a board run's kind). */
  purpose: z.string().nullable(),
  tokens: TokenUsage,
  reportedCostUsd: z.number().nullable(),
});
export type ActivityUsageRow = z.infer<typeof ActivityUsageRow>;

/**
 * A session or thread read since `since`, whole: every row it has on the machine, which replace what the machine sent
 * of it before.
 */
export const ActivityUsage = z.object({
  /** The task it was asked for. */
  taskId: z.string(),
  /** A session, or a thread's own turns and the sessions behind it. */
  harness: UsageHarness,
  sessionId: z.string().min(1),
  rows: z.array(ActivityUsageRow).max(ACTIVITY_ROWS_MAX),
  /** A thread's: the provider sessions behind it, as the machine found them. */
  behind: z
    .array(z.object({ harness: UsageHarness, sessionId: z.string().min(1) }))
    .max(ACTIVITY_LINKS_MAX)
    .default([]),
});
export type ActivityUsage = z.infer<typeof ActivityUsage>;

export const ActivityReport = z.object({
  commits: z.array(ActivityCommit).max(ACTIVITY_COMMITS_MAX),
  /** At most one per session and thread asked about. */
  usage: z.array(ActivityUsage).max(2 * ACTIVITY_LINKS_MAX),
  /** The machine's time the read started at: the next read's `since`. */
  readTo: z.iso.datetime(),
});
export type ActivityReport = z.infer<typeof ActivityReport>;

/** The subject git gives a `git merge --squash` result, which is the branch's commits again and never counts. */
export const SQUASH_SUBJECT = "Squashed commit of the following";
