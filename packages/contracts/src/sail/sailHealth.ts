import { taskLabel } from "../taskNumbers.ts";
import { z } from "zod";
import { parseTaskPrRunKey } from "../reviews/prReview.ts";
import { repoPrKeyPrefixOf } from "../reviews/repoPrReview.ts";
import { isPassingError } from "./passingErrors.ts";
import { unretiredKey } from "./runKeys.ts";
import {
  SAIL_ORCHESTRATE,
  SAIL_START_PLANNED,
  SailRun,
  BOARD_RESTARTED_ERROR,
  type SailHint,
  type SailAutomation,
  type SailConfig,
} from "./sail.ts";

// How each automation is doing: its week in numbers, the tuning hints read from them, and auto-pause
// (docs/features/sail.md#health-and-hints).

/** Failures in a row, in one project, after which an automation pauses itself there. */
export const SAIL_AUTO_PAUSE_FAILURES = 3;

/** How long a pause made only by passing errors (isPassingError) lasts before it lifts itself. */
export const SAIL_PASSING_PAUSE_MINUTES = 30;

/** Days in an automation's week: today and the six before it, in local time. */
export const AUTOMATION_WEEK_DAYS = 7;

/** Real finished runs a week lists, newest first. */
export const AUTOMATION_WEEK_LAST_RUNS = 5;

/** `POST /api/sail/auto-pauses/resume`: runs it there again, counting failures from now. */
export const ResumeAutoPauseInput = z.object({ automation: z.string().min(1), projectId: z.string().min(1) });
export type ResumeAutoPauseInput = z.infer<typeof ResumeAutoPauseInput>;

/**
 * What a failed run was about, for counting failures: runs of one automation on one pull request at one head commit
 * share it, so three reviewers that start together and meet one problem are one failure, and so are their retries.
 * Any other run is its own, a custom automation's on failing checks, a conflict or a newly linked PR too: their keys
 * name when that began, not the head, which may have moved between two tries.
 */
export function failureSubject(run: Pick<SailRun, "id" | "dedupeKey">): string {
  const key = unretiredKey(run.dedupeKey);
  // Another person's PR: `review:repo:<host>/<repo>#<number>:<head>:…`.
  const repoPr = repoPrKeyPrefixOf(key);
  if (repoPr !== null) return `${repoPr}${key.slice(repoPr.length).split(":")[0]}`;
  const taskPr = parseTaskPrRunKey(key);
  if (taskPr) return `${taskPr.linkId}:${taskPr.headOid}`;
  // A custom automation's on a merged PR, whose head no longer moves: `pr_merged:<link>`.
  if (key.startsWith("pr_merged:")) return key;
  // Fix PRs' and Merge ready PRs' own: `fix:pr:<link>:<head>:…`, `fix:resolve:…`, `merge:<link>:<head>`, `main:…`. And a
  // custom automation's on new commits: `pr_head:<link>:<head>`.
  const own = /^(?:fix:(?:pr|resolve)|merge|main|pr_head):([^:]+):([0-9a-f]{7,64})(?::|$)/.exec(key);
  return own ? `${own[1]}:${own[2]}` : run.id;
}

/**
 * How many times an automation failed in a row, newest first, the newest failure, and whether every one of them was a
 * passing error (isPassingError). `runs` are its real finished runs in one project, newest first. Failures on one pull
 * request at one head count once (failureSubject). A skipped run did nothing either way, and one the board's restart
 * failed wasn't the automation's fault, so neither counts nor breaks the streak; a success ends it.
 */
export function failureStreak(runs: ReadonlyArray<Pick<SailRun, "id" | "dedupeKey" | "status" | "error" | "dryRun">>): {
  count: number;
  last: string | null;
  passing: boolean;
} {
  const subjects = new Set<string>();
  let last: string | null = null;
  let passing = true;
  for (const run of runs) {
    if (run.dryRun || run.status === "skipped" || run.status === "queued" || run.status === "running") continue;
    if (run.status === "succeeded") break;
    if ((run.error ?? "").startsWith(BOARD_RESTARTED_ERROR)) continue;
    subjects.add(failureSubject(run));
    last ??= run.error;
    passing &&= isPassingError(run.error);
  }
  return { count: subjects.size, last, passing: passing && subjects.size > 0 };
}

/** The reason an auto-pause shows. */
export const autoPauseReason = (count: number, lastError: string | null): string =>
  `Failed ${count} times in a row.${lastError ? ` The last: ${lastError}` : ""}`;

/** The reason once a run still going at a pause that would have lifted itself failed for a lasting reason. */
export const latePauseReason = (error: string | null): string =>
  `A run that was still going when it paused failed for a reason that doesn't pass by itself.${error ? ` The error: ${error}` : ""}`;

/** `GET /api/sail/automations/:automation/week`: an automation's last seven days, for its This week section. */
export const AutomationWeek = z.object({
  automation: z.string(),
  /** Local midnight six days ago, where the week starts. */
  since: z.string(),
  /** Real runs that acted (succeeded, failed or still going); skipped ones did nothing. */
  runs: z.number().int(),
  failed: z.number().int(),
  /** Real runs that stopped because the PR's head moved, to act on the new head. */
  deferred: z.number().int(),
  spendUsd: z.number(),
  /** What dry run recorded instead of acting. */
  wouldRun: z.number().int(),
  /** PRs Fix PRs gave up on, by attempt budget: its review and failing checks, or review comments. */
  gaveUp: z.object({ review: z.number().int(), comments: z.number().int() }),
  /** The newest give-up run of each budget this week, so a hint about them is new only once another one comes. */
  lastGaveUp: z.object({ review: z.string().nullable(), comments: z.string().nullable() }),
  /** Oldest first, one per local day ("2026-11-07"). */
  days: z.array(z.object({ date: z.string(), runs: z.number().int(), failed: z.number().int() })),
  /** Its newest real finished runs, newest first. */
  lastRuns: z.array(SailRun),
});
export type AutomationWeek = z.infer<typeof AutomationWeek>;

/** `POST /api/sail/hints/dismiss`. */
export const DismissHintInput = z.object({ id: z.string().min(1).max(2000) });
export type DismissHintInput = z.infer<typeof DismissHintInput>;

/** Real runs of the week before Orchestrate is told it runs more often than it needs in a project. */
export const ORCHESTRATE_BUSY_RUNS = 40;
/** The most attempts Fix PRs allows per budget (its `attempts` and `commentAttempts` fields). */
const MAX_PR_ROUNDS = { attempts: 10, commentAttempts: 20 } as const;
/** The longest Orchestrate interval, in minutes. */
const MAX_ORCHESTRATE_MINUTES = 1440;

export interface AutomationHintInput {
  automation: Pick<SailAutomation, "key" | "title">;
  week: AutomationWeek;
  /** Its effective config at the board scope. */
  boardConfig: SailConfig;
  /**
   * Orchestrate only: its runs this week that acted since its board setting last changed. A changed interval starts
   * the count again, so the hint asks again only once the new interval has run often too.
   */
  runsSinceConfigChange?: number;
  /** Start planned only: Planned tasks with a plan that nothing blocks, in projects where it is on, by flag. */
  planned?: {
    flagged: number;
    /** Neither flagged nor switched off for Sail by hand: what a flag would start. */
    unflagged: ReadonlyArray<{ id: string; number: number }>;
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const taskList = (tasks: ReadonlyArray<{ number: number }>): string => {
  const refs = tasks.map((t) => taskLabel(t));
  if (refs.length <= 3) return refs.length === 1 ? refs[0]! : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`;
  return `${refs.slice(0, 3).join(", ")}…`;
};

/** The prompt that hands an agent an automation's recent failures to look into. */
export function fixAutomationPrompt(
  title: string,
  runs: ReadonlyArray<Pick<SailRun, "id" | "status" | "summary" | "error" | "detail" | "createdAt">>,
): string {
  const failed = runs.filter((r) => r.status === "failed");
  return [
    `The Sail automation "${title}" keeps failing. Find out why and fix what you can: its setup, the project, or the script or prompt it runs. Tell me what you found and what you changed.`,
    "",
    ...failed.flatMap((r) => [
      `Run ${r.id} (${r.createdAt}): ${r.error ?? r.summary}`,
      ...(r.detail ? ["Output tail:", "```", r.detail.slice(-1500), "```"] : []),
      "",
    ]),
  ]
    .join("\n")
    .trim();
}

/**
 * The hints for one automation, from its week: Fix PRs giving up at the attempt cap (raise it), a run of failures (ask
 * an agent), Start planned on with nothing flagged (flag them), and Orchestrate running often (less often).
 */
export function automationHints(input: AutomationHintInput): SailHint[] {
  const { automation, week, boardConfig, planned } = input;
  const hints: SailHint[] = [];
  const key = automation.key;

  const budgets = [
    { budget: "review", count: week.gaveUp.review, field: "attempts", what: "on checks and reviews" },
    { budget: "comments", count: week.gaveUp.comments, field: "commentAttempts", what: "on review comments" },
  ] as const;
  for (const { budget, count, field, what } of budgets) {
    const cap = boardConfig[field];
    const newest = week.lastGaveUp[budget];
    if (typeof cap !== "number" || count < 2 || cap >= MAX_PR_ROUNDS[field] || !newest) continue;
    hints.push({
      // Keyed by the newest give-up, not the cap: raising the cap dismisses it, and only a give-up after that (at the
      // new cap) brings it back, though the week still counts the older ones.
      id: `gave_up:${key}:${budget}:${newest}`,
      automation: key,
      tone: "warning",
      text: `Gave up on ${plural(count, "PR")} this week after running out of attempts ${what} (the limit is ${cap}).`,
      action: { kind: "board_config", label: `Raise to ${cap + 1}`, key: field, value: cap + 1 },
      done: `Attempts ${what}: ${cap} → ${cap + 1}`,
    });
  }

  const recent = week.lastRuns.slice(0, AUTOMATION_WEEK_LAST_RUNS);
  const failures = recent.filter((r) => r.status === "failed" && !(r.error ?? "").startsWith(BOARD_RESTARTED_ERROR));
  if (failures.length >= 3) {
    const errors = [...new Set(failures.map((r) => r.error).filter((e): e is string => !!e))];
    hints.push({
      id: `failing:${key}:${failures[0]!.id}`,
      automation: key,
      tone: "danger",
      text: `Failed ${failures.length} of its last ${recent.length} runs${errors.length === 1 ? `, all with “${errors[0]}”` : ""}.`,
      action: {
        kind: "ask_agent",
        label: "Ask an agent to fix",
        prompt: fixAutomationPrompt(automation.title, recent),
      },
      done: "Prompt copied: paste it into an agent session",
    });
  }

  if (key === SAIL_START_PLANNED && planned && planned.flagged === 0 && planned.unflagged.length > 0) {
    const tasks = [...planned.unflagged].sort((a, b) => a.number - b.number);
    const n = tasks.length;
    hints.push({
      id: `unflagged:${tasks.map((t) => t.id).join(",")}`,
      automation: key,
      tone: "warning",
      text: `${plural(n, "Planned task")} ${n === 1 ? "has" : "have"} a plan but ${n === 1 ? "isn't" : "aren't"} flagged for Sail, so this won't start ${n === 1 ? "it" : "them"}.`,
      action: { kind: "flag_tasks", label: `Flag ${taskList(tasks)}`, taskIds: tasks.map((t) => t.id) },
      done: `Flagged ${taskList(tasks)} for Sail`,
    });
  }

  const every = typeof boardConfig.everyMinutes === "number" ? boardConfig.everyMinutes : null;
  const busy = input.runsSinceConfigChange ?? week.runs;
  if (key === SAIL_ORCHESTRATE && every !== null && busy >= ORCHESTRATE_BUSY_RUNS) {
    const next = Math.min(every * 2, MAX_ORCHESTRATE_MINUTES);
    if (next > every) {
      hints.push({
        id: `busy:${key}:${every}`,
        automation: key,
        tone: "info",
        text: `Ran ${busy} times this week at every ${every} minutes. If most runs found nothing to do, checking every ${next} minutes costs less.`,
        action: { kind: "board_config", label: `Every ${next} minutes`, key: "everyMinutes", value: next },
        done: `Orchestrate: every ${every} → ${next} minutes`,
      });
    }
  }
  return hints;
}
