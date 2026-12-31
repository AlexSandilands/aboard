import { z } from "zod";
import { SailRun, type SailAutomation } from "./sail.ts";
import { CUSTOM_AUTOMATION_PREFIX } from "./customAutomations.ts";

// The run history page: a paged, filterable list of an automation's runs, and deleting them by hand
// (docs/features/sail.md#run-history).

/** The `automation` value that lists the runs of every automation together. */
export const SAIL_ALL_RUNS = "all";

export const RUN_PAGE_DEFAULT = 50;
export const RUN_PAGE_MAX = 100;

/** A run younger than this is never deleted by hand: a pass could redo what its dedupe key stopped (a slot, a notice). */
export const RUN_DELETE_MIN_AGE_MS = 24 * 60 * 60_000;

/** The most runs one delete by id takes; the page stops ticking there (a filter has no such limit). */
export const RUN_DELETE_IDS_MAX = 500;

const RunTime = z.iso.datetime({ offset: true });

/**
 * How a run ended, as the history page filters it. `deferred` is a skipped run that stopped for a reason of its own
 * (the PR's head moved), `skipped` the other real skipped runs, `preview` what dry run recorded instead of acting, and
 * `active` a run still queued or running.
 */
export const SailRunOutcome = z.enum(["failed", "succeeded", "deferred", "skipped", "preview", "active"]);
export type SailRunOutcome = z.infer<typeof SailRunOutcome>;

/** What the history page filters by, and what "delete all matching" deletes. `since` is inclusive, `until` exclusive. */
export const SailRunFilter = z.object({
  /** An automation's key, or `SAIL_ALL_RUNS`. */
  automation: z.string().min(1),
  projectId: z.string().min(1).optional(),
  /** The runs of one task, by its id. */
  taskId: z.string().min(1).optional(),
  since: RunTime.optional(),
  until: RunTime.optional(),
  outcome: SailRunOutcome.optional(),
  /** Matches the run id, the project's title, a `#N` task number, and the summary and handover text. */
  q: z.string().trim().min(1).max(200).optional(),
});
export type SailRunFilter = z.infer<typeof SailRunFilter>;

/** `GET /api/sail/runs/history`: the filter plus where to continue from. */
export const ListSailRunsQuery = SailRunFilter.extend({
  /** The `nextCursor` of the previous page; leave out for the newest. */
  cursor: z.string().min(1).max(300).optional(),
  limit: z.coerce.number().int().min(1).max(RUN_PAGE_MAX).optional(),
});
export type ListSailRunsQuery = z.infer<typeof ListSailRunsQuery>;

export const SailRunPage = z.object({
  runs: z.array(SailRun),
  /** Null on the last page. Opaque: pass it back unchanged. */
  nextCursor: z.string().nullable(),
});
export type SailRunPage = z.infer<typeof SailRunPage>;

/** Why a run survived a delete, the first that applies in this order. */
export const SailKeptReason = z.enum([
  "active",
  "worktree",
  "machine_worktree",
  "open_task",
  "task_key",
  "latest_answer",
  "recent",
]);
export type SailKeptReason = z.infer<typeof SailKeptReason>;

export const KEPT_REASON_TEXT: Record<SailKeptReason, string> = {
  active: "still queued or running",
  worktree: "its worktree is still on disk",
  machine_worktree:
    "its worktree is on a machine that still holds its task or hasn't yet been told to let it go, which cleans it up then",
  open_task: "on a task that isn't done (its counts and dedupe keys are still read)",
  task_key: "a custom or Auto-archive run on a task, whose dedupe key stops it acting on the task again",
  latest_answer: "the latest answer of a scheduled agent, which its next run is handed",
  recent: "less than a day old",
};

/** `POST /api/sail/runs/delete`: either these runs, or every run matching a filter. */
export const DeleteSailRunsInput = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(RUN_DELETE_IDS_MAX).optional(),
    filter: SailRunFilter.optional(),
    /** Count what would be deleted and what would be kept, and delete nothing. */
    preview: z.boolean().optional(),
  })
  .refine((input) => (input.ids === undefined) !== (input.filter === undefined), {
    message: "Pass either ids or filter",
  });
export type DeleteSailRunsInput = z.infer<typeof DeleteSailRunsInput>;

export const DeleteSailRunsResult = z.object({
  preview: z.boolean(),
  /** Runs removed; in a preview, the runs that would be. */
  deleted: z.number().int(),
  /** Runs asked for that were left alone, with why. */
  kept: z.number().int(),
  keptReasons: z.array(z.object({ reason: SailKeptReason, count: z.number().int() })),
});
export type DeleteSailRunsResult = z.infer<typeof DeleteSailRunsResult>;

/**
 * Titles of automations the board no longer ships (or has since renamed or folded into another), so their old runs
 * still read plainly in the history and in reports.
 */
export const RETIRED_AUTOMATION_TITLES: Readonly<Record<string, string>> = {
  unstick: "Remind me about stuck tasks",
  unblock_dependents: "Unblock dependents",
  fix_pr_findings: "Fix PR findings",
};

/**
 * What an automation is called, never its raw key: its title in the catalogue, a retired one's old title, "Removed
 * custom automation" for a custom one since deleted, or else the key made readable ("nightly_sync" → "Nightly sync").
 */
export function automationTitleOf(
  automations: ReadonlyArray<Pick<SailAutomation, "key" | "title">>,
  key: string,
): string {
  const listed = automations.find((a) => a.key === key)?.title;
  if (listed) return listed;
  const retired = RETIRED_AUTOMATION_TITLES[key];
  if (retired) return retired;
  if (key.startsWith(CUSTOM_AUTOMATION_PREFIX)) return "Removed custom automation";
  const words = key.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}
