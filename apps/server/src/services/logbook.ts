import {
  SAIL_ACTOR,
  SAIL_REVIEW_PRS,
  SAIL_UNSTICK,
  BOARD_RESTARTED_ERROR,
  UNSTICK_STALE_PREFIX,
  type SailRun,
  type SailRunStatus,
  prReviewOutput,
  reviewRunGaveUp,
  type FindingSeverity,
  type FindingStatus,
  type PrReviewRunOutput,
  type LogbookEntry,
  type TaskStatus,
} from "@repo/contracts";
import { localDay } from "../integrations/usage/usageFiles.ts";
import type { Core } from "./core.ts";
import type { UsageService } from "./usage.ts";

const localDayOf = (d: Date): string => localDay(d.toISOString())!;

/** The board's own runs, named as the stats page names them. */
const BOARD_RUN_NAMES: Record<string, string> = {
  review: "Board review",
  import: "Issue import",
  ask: "Settings questions",
  checklist: "Project checklists",
};

/** The statuses a task waits in before Done, in column order. */
export const OPEN_STATUSES = ["backlog", "planned", "in_progress", "review"] as const satisfies readonly TaskStatus[];

/** One stretch a task spent in a status; `until` is null for the one it is still in. */
export interface StatusStay {
  status: TaskStatus;
  since: string;
  until: string | null;
}

/**
 * Where a task was and when, rebuilt from its moves (`status_changed` and `closed` events, oldest first). It started in
 * the status its first move left, or in `current` when it never moved; a close carries no `to` and means Done.
 */
export function statusStays(createdAt: string, moves: readonly LogbookEntry[], current: TaskStatus): StatusStay[] {
  let status = moves[0] ? (moves[0].payload.from as TaskStatus) : current;
  let since = createdAt;
  const stays: StatusStay[] = [];
  for (const move of moves) {
    stays.push({ status, since, until: move.at });
    status = move.payload.to === undefined ? "done" : (move.payload.to as TaskStatus);
    since = move.at;
  }
  stays.push({ status, since, until: null });
  return stays;
}

export interface LogbookTask {
  number: number;
  /** The machine prefix of a task a machine numbered (`#E7`); absent or empty otherwise. */
  numberPrefix?: string;
  title: string;
}

/** A task that reached Done in the window. */
export interface FinishedTask extends LogbookTask {
  finishedAt: string;
  /** Set when it was closed without being done here (duplicate, won't do, completed elsewhere). */
  resolution: string | null;
  /** Milliseconds spent in each status before it finished, whatever the window. */
  inStatus: Partial<Record<(typeof OPEN_STATUSES)[number], number>>;
  /** Local review rounds it had in all. */
  localRounds: number;
  /** Sail PR review rounds it had in all (the highest round number reached). */
  prRounds: number;
  stepsBlocked: number;
  stepsSkipped: number;
}

export interface LocalFinding extends LogbookTask {
  label: string;
  severity: FindingSeverity;
  status: FindingStatus;
  file: string | null;
  title: string;
}

export interface LogbookPrReview extends LogbookTask {
  round: number;
  maxRounds: number;
  counts: PrReviewRunOutput["counts"];
  fyi: number;
  handoff: PrReviewRunOutput["handoff"];
}

export interface RunFailure {
  task: LogbookTask | null;
  reason: string;
  /** The run was cut short by the board restarting, not by anything it did. */
  restarted: boolean;
}

/** One automation's real runs that finished in the window. */
export interface LogbookAutomation {
  key: string;
  title: string;
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  /** Runs that followed a failed run of the same automation on the same task in the window. */
  retries: number;
  /** Runs that ended by saying Sail gave up. */
  gaveUp: number;
  failures: RunFailure[];
}

export interface Stall extends LogbookTask {
  kind: "stale" | "waiting";
  at: string;
  text: string;
}

/** The reason a failed run gives, which is what says whether the board's restart cut it short. */
export const failureReason = (run: SailRun): string => run.error ?? run.summary;

/** Whether the run was cut short by the board restarting, not by anything it did. */
export const wasRestarted = (run: SailRun): boolean =>
  run.status === "failed" && failureReason(run).startsWith(BOARD_RESTARTED_ERROR);

/** Whether a run is Unstick finding a task stalled, and which way: quiet for too long, or waiting on input. */
export function stallKind(run: SailRun): Stall["kind"] | null {
  if (run.automation !== SAIL_UNSTICK || run.status !== "succeeded" || !run.taskId) return null;
  return run.summary.startsWith(UNSTICK_STALE_PREFIX) ? "stale" : "waiting";
}

export interface LogbookNote extends LogbookTask {
  at: string;
  actor: string;
  text: string;
}

/** One line of a spend list: what it is and its cost in dollars. */
export interface SpendItem {
  key: string;
  costUsd: number;
}

/**
 * What agents spent in the window (token-usage.md): API-equivalent estimates, except a run's own reported cost. Each
 * session counts once under the task that linked it first, as on the stats page; usage is by local day, so the window
 * is widened to whole days.
 */
export interface LogbookSpend {
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
  tasks: Array<LogbookTask & { costUsd: number }>;
  models: SpendItem[];
  harnesses: SpendItem[];
  /** Board runs by automation (or "review" for the board reviewer). */
  automations: SpendItem[];
  /** What Sail's runs reported themselves (Claude Code runs only), whatever the tokens say. */
  sailReportedUsd: number;
}

export interface BoardLogbook {
  from: string;
  to: string;
  /** Null for the whole board. */
  project: { id: string; title: string } | null;
  finished: FinishedTask[];
  reviews: {
    rounds: { total: number; failed: number; stalled: number };
    local: LocalFinding[];
    pr: LogbookPrReview[];
  };
  runs: LogbookAutomation[];
  stalls: Stall[];
  notes: LogbookNote[];
  spend: LogbookSpend;
}

/** What happened on the board in a window, read from the Logbook, reviews and Sail runs. */
export interface LogbookService {
  /**
   * Everything in `[from, to)`, for one project or all of them. With `machineId`, only the Sail runs that worked on
   * that machine (PR review rounds counted from them alone) and the usage it reported, and no stalls from the inbox,
   * which don't say where they happened: an Improve automations run reviews its own machine's.
   */
  between(from: Date, to: Date, projectId?: string, machineId?: string): BoardLogbook;
}

export function createLogbookService(
  core: Core,
  deps: { automationTitle: (key: string) => string; usage: Pick<UsageService, "attributed"> },
): LogbookService {
  const { repos } = core;

  return {
    between(from, to, projectId, machineId) {
      const [start, end] = [from.toISOString(), to.toISOString()];
      const project = projectId ? repos.projects.get(projectId) : null;
      const projectOf = new Map<string, string>();
      const refs = new Map<string, LogbookTask>();
      /** The task's number and title, and whether it is in scope (its project, when one was asked for). */
      const taskRef = (taskId: string | null): LogbookTask | null => {
        if (!taskId) return null;
        let ref = refs.get(taskId);
        if (!ref) {
          const task = repos.tasks.get(taskId);
          if (!task) return null;
          ref = { number: task.number, numberPrefix: task.numberPrefix, title: task.title };
          refs.set(taskId, ref);
          projectOf.set(taskId, task.projectId);
        }
        return ref;
      };
      const inScope = (taskId: string | null, runProject?: string | null): boolean => {
        if (!projectId) return true;
        if (runProject) return runProject === projectId;
        if (!taskRef(taskId)) return false;
        return projectOf.get(taskId!) === projectId;
      };

      // Tasks finished: a move to Done, or a close. Epics follow their tasks, so they aren't work of their own.
      const lastFinish = new Map<string, { at: string; resolution: string | null }>();
      for (const e of repos.logbook.between(["status_changed", "closed"], start, end)) {
        if (projectId && e.projectId !== projectId) continue;
        if (e.type === "status_changed" && e.payload.to !== "done") continue;
        if (e.payload.fromChildren) continue;
        lastFinish.set(e.taskId, {
          at: e.at,
          resolution: e.type === "closed" && typeof e.payload.resolution === "string" ? e.payload.resolution : null,
        });
      }
      const finishedIds = [...lastFinish.keys()].filter((id) => repos.tasks.get(id)?.kind !== "epic");
      const history = repos.logbook.ofTypes(finishedIds, ["status_changed", "closed", "step_updated"]);
      const rounds = new Map<string, number>();
      for (const r of repos.reviews.forTasks(finishedIds)) rounds.set(r.taskId, (rounds.get(r.taskId) ?? 0) + 1);
      const finished: FinishedTask[] = [];
      for (const id of finishedIds) {
        const task = repos.tasks.get(id)!;
        const done = lastFinish.get(id)!;
        const mine = history.filter((e) => e.taskId === id && e.at <= done.at);
        const moves = mine.filter((e) => e.type !== "step_updated");
        const inStatus: FinishedTask["inStatus"] = {};
        for (const stay of statusStays(task.createdAt, moves, "backlog")) {
          const open = OPEN_STATUSES.find((s) => s === stay.status);
          if (open && stay.until) {
            inStatus[open] = (inStatus[open] ?? 0) + Math.max(0, Date.parse(stay.until) - Date.parse(stay.since));
          }
        }
        const steps = mine.filter((e) => e.type === "step_updated");
        const taskRuns = repos.sailRuns.forTask(id, 200);
        const counted = machineId
          ? repos.sailRuns.onMachine(
              taskRuns.map((r) => r.id),
              machineId,
            )
          : null;
        const prRounds = taskRuns
          .filter((run) => !counted || counted.has(run.id))
          .reduce((max, run) => Math.max(max, prReviewOutput(run)?.round ?? 0), 0);
        finished.push({
          number: task.number,
          numberPrefix: task.numberPrefix,
          title: task.title,
          finishedAt: done.at,
          resolution: done.resolution,
          inStatus,
          localRounds: rounds.get(id) ?? 0,
          prRounds,
          stepsBlocked: steps.filter((e) => e.payload.to === "blocked").length,
          stepsSkipped: steps.filter((e) => e.payload.to === "skipped").length,
        });
      }
      finished.sort((a, b) => a.finishedAt.localeCompare(b.finishedAt) || a.number - b.number);

      // Local review rounds and the findings they raised.
      const localRounds = repos.reviews.roundsBetween(start, end).filter((r) => inScope(r.taskId));
      const local: LocalFinding[] = [];
      for (const f of repos.reviews.findingsBetween(start, end)) {
        const ref = inScope(f.taskId) ? taskRef(f.taskId) : null;
        if (!ref) continue;
        local.push({
          ...ref,
          label: `R${f.round}.${f.position}`,
          severity: f.severity,
          status: f.status,
          file: f.file,
          title: f.title,
        });
      }

      // Sail runs count in the period they finished in, so a long one that fails later is reported then.
      const byAutomation = new Map<string, LogbookAutomation>();
      // The last status of each automation's run on a task: a run that follows a failed one is a retry. Review and fix
      // rounds run on a task again and again by design, and aren't.
      const lastOnTask = new Map<string, SailRunStatus>();
      const pr: LogbookPrReview[] = [];
      const stalls = new Map<string, Stall>();
      const addStall = (stall: Stall & { taskId: string }) => {
        const key = `${stall.taskId}:${stall.kind}`;
        if (!stalls.has(key)) stalls.set(key, stall);
      };
      let sailReportedUsd = 0;
      for (const run of repos.sailRuns.between(start, end, [], machineId ?? null)) {
        if (!inScope(run.taskId, run.projectId)) continue;
        sailReportedUsd += run.costUsd ?? 0;
        const ref = taskRef(run.taskId);
        let group = byAutomation.get(run.automation);
        if (!group) {
          group = {
            key: run.automation,
            title: deps.automationTitle(run.automation),
            total: 0,
            succeeded: 0,
            failed: 0,
            skipped: 0,
            retries: 0,
            gaveUp: 0,
            failures: [],
          };
          byAutomation.set(run.automation, group);
        }
        group.total += 1;
        if (run.status === "succeeded") group.succeeded += 1;
        if (run.status === "skipped") group.skipped += 1;
        if (run.status === "failed") {
          group.failed += 1;
          group.failures.push({ task: ref, reason: failureReason(run), restarted: wasRestarted(run) });
        }
        if (run.taskId) {
          const key = `${run.automation}:${run.taskId}`;
          if (lastOnTask.get(key) === "failed") group.retries += 1;
          lastOnTask.set(key, run.status);
        }
        const review = run.automation === SAIL_REVIEW_PRS ? prReviewOutput(run) : null;
        if (reviewRunGaveUp(run)) group.gaveUp += 1;
        if (review && ref) {
          pr.push({
            ...ref,
            round: review.round,
            maxRounds: review.maxRounds,
            counts: review.counts,
            fyi: review.fyi,
            handoff: review.handoff,
          });
        }
        const stall = stallKind(run);
        if (stall && run.taskId && ref) {
          addStall({
            ...ref,
            taskId: run.taskId,
            kind: stall,
            at: run.finishedAt ?? run.updatedAt,
            text: run.summary,
          });
        }
      }
      const runs = [...byAutomation.values()].sort((a, b) => b.failed - a.failed || b.total - a.total);

      // Threads that waited on input are announced to the inbox, as are tasks that went quiet since the reminders
      // moved there; the runs above are the history of the Unstick automation they replace.
      const stallKinds = {
        thread_waiting: "waiting",
        session_waiting: "waiting",
        thread_waited: "waiting",
        task_quiet: "stale",
      } as const;
      for (const n of machineId
        ? []
        : repos.notifications.between(Object.keys(stallKinds) as Array<keyof typeof stallKinds>, start, end)) {
        const ref = n.taskId && inScope(n.taskId) ? taskRef(n.taskId) : null;
        if (ref)
          addStall({
            ...ref,
            taskId: n.taskId!,
            kind: stallKinds[n.kind as keyof typeof stallKinds],
            at: n.createdAt,
            text: n.kind === "thread_waiting" || n.kind === "session_waiting" ? n.title : n.body,
          });
      }

      // The latest note of each task, newest first: a task's handover is its last note, and a busy task's progress
      // notes would otherwise crowd the others out.
      const notes: LogbookNote[] = [];
      const noted = new Set<string>();
      for (const e of repos.logbook.between(["note"], start, end).reverse()) {
        if (e.actor === SAIL_ACTOR || (projectId && e.projectId !== projectId) || noted.has(e.taskId)) continue;
        noted.add(e.taskId);
        notes.push({
          number: e.number,
          title: e.title,
          at: e.at,
          actor: e.actor,
          text: typeof e.payload.text === "string" ? e.payload.text : "",
        });
      }

      // Spend, attributed as the stats page does it.
      const spendOf = (map: Map<string, number>, key: string, cost: number) => map.set(key, (map.get(key) ?? 0) + cost);
      const [byTask, byModel, byHarness, byPurpose] = [
        new Map<string, number>(),
        new Map<string, number>(),
        new Map<string, number>(),
        new Map<string, number>(),
      ];
      const spend: LogbookSpend = {
        costUsd: 0,
        tokens: 0,
        unpricedTokens: 0,
        tasks: [],
        models: [],
        harnesses: [],
        automations: [],
        sailReportedUsd,
      };
      const nextDay = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
      for (const { row, taskId, harness, purpose, costUsd: cost, tokens } of deps.usage.attributed(
        localDayOf(from),
        localDayOf(nextDay),
      )) {
        if (projectId && !(taskId && inScope(taskId))) continue;
        if (machineId && row.machineId !== machineId) continue;
        spend.tokens += tokens;
        if (cost === null) {
          spend.unpricedTokens += tokens;
          continue;
        }
        spend.costUsd += cost;
        spendOf(byModel, row.model || "unknown model", cost);
        spendOf(byHarness, harness, cost);
        if (purpose) spendOf(byPurpose, purpose, cost);
        if (taskId && taskRef(taskId)) spendOf(byTask, taskId, cost);
      }
      const ranked = (map: Map<string, number>): SpendItem[] =>
        [...map]
          .map(([key, costUsd]) => ({ key, costUsd }))
          .sort((a, b) => b.costUsd - a.costUsd || a.key.localeCompare(b.key));
      spend.tasks = ranked(byTask).map(({ key, costUsd }) => ({ ...taskRef(key)!, costUsd }));
      spend.models = ranked(byModel);
      spend.harnesses = ranked(byHarness);
      spend.automations = ranked(byPurpose).map(({ key, costUsd }) => ({
        key: BOARD_RUN_NAMES[key] ?? deps.automationTitle(key),
        costUsd,
      }));

      return {
        from: start,
        to: end,
        project: project ? { id: project.id, title: project.title } : null,
        finished,
        reviews: {
          rounds: {
            total: localRounds.length,
            failed: localRounds.filter((r) => r.status === "failed").length,
            stalled: localRounds.filter((r) => r.status === "stalled").length,
          },
          local,
          pr,
        },
        runs,
        stalls: [...stalls.values()].sort((a, b) => a.at.localeCompare(b.at)),
        notes,
        spend,
      };
    },
  };
}
