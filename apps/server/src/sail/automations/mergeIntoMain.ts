import {
  MAIN_HOLD_KEY_PREFIX,
  taskLabel,
  taskTarget,
  SAIL_MERGE_EPIC_PRS,
  type SailRun,
  type TaskSummary,
} from "@repo/contracts";
import { createHash } from "node:crypto";
import { AppError } from "../../errors.ts";
import { isTransientHostError, rateLimitOf } from "../../integrations/git/gitHost.ts";
import type { GitHostActions } from "../../integrations/git/gitHosts.ts";
import { autoMergeVerdict } from "../../integrations/git/mergeTaskPr.ts";
import { MergeTargetError } from "../../integrations/git/prMerge.ts";
import { messageOf } from "../../integrations/util.ts";
import type { Services } from "../../services/types.ts";
import {
  approvalRefusal,
  awaitsApproval,
  checksWaitEnds,
  isPrLink,
  mergeRetryAt,
  NEEDS_APPROVAL,
  type PrLink,
} from "../mergeGate.ts";
import type { ActionResult, Candidate } from "../types.ts";

// Merge ready PRs outside epics (docs/guide/sail.md#merge-ready-prs): a task the user flagged for auto-merge has its one
// open PR merged into its target branch, or with none into the default branch, once merge_task_pr's own rules
// (autoMergeVerdict) say it's ready, one PR at a time per repository, and only once every other candidate there has been
// read again since the last merge. The default branch needs Into main as well, however the task came to go there.

export interface MainMergeData {
  kind: "main_merge";
  linkId: string;
  headOid: string;
  base: string;
  number: number;
  /** Which try at this head this is, from 1. */
  attempt: number;
}

export interface MainHoldData {
  kind: "main_hold";
  reason: string;
}

/** Tries per PR head when a merge fails for a reason that may pass, before asking the user. */
export const MAIN_MERGE_ATTEMPTS = 3;

/** A merge the host refused for now: a race with another merge or a push, or GitHub still working mergeability out. */
const PASSING = /base branch was modified|head branch was modified|try again in a minute/i;

/** On a skipped merge run: it settled nothing, so the head may be tried again. */
const RETRY = { retry: true };
/** A skip from the re-check before the merge: nothing was tried, so it doesn't count as a try. */
const RECHECK = { retry: true, recheck: true };

const hashOf = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 12);

const repoOf = (link: PrLink) => `${link.ref.host}/${link.ref.repo}`;

/** Earlier Into main runs at this PR head; a retry only follows ones that ended without settling anything. */
export function mainRuns(runs: readonly SailRun[], linkId: string, headOid: string) {
  const key = `main:${linkId}:${headOid}`;
  const ofHead = runs.filter(
    (r) =>
      r.automation === SAIL_MERGE_EPIC_PRS && !r.dryRun && (r.dedupeKey === key || r.dedupeKey.startsWith(`${key}:`)),
  );
  return {
    key,
    runs: ofHead.length,
    count: ofHead.filter((r) => r.output?.recheck !== true).length,
    settled: ofHead.some((r) => !(r.status === "skipped" && r.output?.retry === true)),
    /** No sooner than this is it tried again, as the last try failed for a reason that may pass; null: at once. */
    retryAt: mergeRetryAt(ofHead),
  };
}

/**
 * Why Sail's switches don't let it merge the task, or null when they do: its epic's setting, else its project's, else
 * the board's (resolveSail). The repository's default branch needs Into main on top of the automation, whether the task
 * goes there by name, by its project or because nobody named a branch.
 */
export function mergeSwitchOff(services: Services, task: TaskSummary, toDefault: boolean): string | null {
  const automation = services.sail.automations().find((a) => a.key === SAIL_MERGE_EPIC_PRS);
  const resolved = automation && services.sail.resolve(automation, task.projectId, task.parent?.id ?? null);
  if (!resolved?.enabled) return `Merge ready PRs is off for ${taskLabel(task)}`;
  return toDefault && resolved.config?.intoMain !== true ? `Into main is off for ${taskLabel(task)}` : null;
}

/**
 * Whether the task goes into the repository's default branch, as far as its PRs' last read says; true while that isn't
 * known, so Into main is asked for rather than passed over. The merge itself goes by the host's answer at that moment.
 */
export function goesIntoDefault(task: TaskSummary): boolean {
  const { branch } = taskTarget(task);
  if (branch === null) return true;
  const defaults = task.links
    .filter((l): l is PrLink => isPrLink(l) && l.snapshot?.state !== "merged" && l.snapshot?.state !== "closed")
    .map((l) => l.snapshot?.defaultBranch);
  return defaults.length === 0 || defaults.some((name) => name === undefined || name === branch);
}

/** The branch the task goes into, as the texts about it say it. */
const intoOf = (task: TaskSummary): string => taskTarget(task).branch ?? "main";

/** The tasks looked at in a project: open ones in Review flagged for auto-merge, not delivered through an epic's branch. */
const flagged = (tasks: readonly TaskSummary[]) =>
  tasks.filter(
    (t) =>
      t.kind !== "epic" &&
      t.archivedAt === null &&
      t.status === "review" &&
      t.autoMerge === true &&
      taskTarget(t).source !== "epic",
  );

/**
 * The candidates in one project, into their targets or the default branch: at most one merge per repository (the first ready PR, a task before those it
 * blocks, then by number), none in a repository where one is already queued or running, and none for a PR the board
 * hasn't read since the latest merge into its base there (that merge may have left it conflicting). A flagged task held
 * by something only the user can settle (an account that can't merge, two open PRs) gets one notice per PR head and
 * reason. One waiting for an approving review makes nothing.
 */
export function mainCandidates(
  services: Services,
  tasks: readonly TaskSummary[],
  now: Date,
  wakeAt?: (at: number) => void,
): Candidate[] {
  const all = flagged(tasks).filter((t) => mergeSwitchOff(services, t, goesIntoDefault(t)) === null);
  if (all.length === 0) return [];
  const active = services.sail
    .status()
    // Cortex does every merge itself; a run recorded on a machine merges nothing, so it holds no repository here.
    .active.filter((r) => r.automation === SAIL_MERGE_EPIC_PRS && r.taskId !== null && !r.machine);
  const busy = new Set<string>();
  for (const run of active) {
    const task = tasks.find((t) => t.id === run.taskId);
    if (!task || taskTarget(task).source === "epic") continue;
    for (const link of task.links.filter(isPrLink)) busy.add(repoOf(link));
  }

  // When each base last moved by a merge the board saw, per repository: from every merged PR link in the project.
  const merged = tasks.flatMap((t) =>
    t.links.filter((l): l is PrLink => isPrLink(l) && l.snapshot?.state === "merged"),
  );
  const changes = services.links.prChanges(merged.map((l) => l.id));
  const lastMerge = new Map<string, number>();
  for (const link of merged) {
    const at = Date.parse(changes.get(link.id)?.merged ?? link.syncedAt ?? link.createdAt);
    const key = `${repoOf(link)}#${link.snapshot?.baseRef ?? ""}`;
    if (!(at <= (lastMerge.get(key) ?? -Infinity))) lastMerge.set(key, at);
  }

  const ids = new Set(all.map((t) => t.id));
  // A task blocked by another flagged task goes after it, so a change lands before the ones that build on it.
  const ordered = all
    .slice()
    .sort(
      (a, b) =>
        Number(a.blockedBy.some((r) => ids.has(r.id))) - Number(b.blockedBy.some((r) => ids.has(r.id))) ||
        a.number - b.number,
    );

  const taken = new Set<string>();
  const out: Candidate[] = [];
  for (const task of ordered) {
    const verdict = autoMergeVerdict(services, task, now.getTime());
    if (verdict.kind === "wait") {
      const until = verdict.link && checksWaitEnds(services, verdict.link, now.getTime());
      if (until) wakeAt?.(until);
      continue;
    }
    if (verdict.kind === "yours") {
      const head = verdict.link?.snapshot?.headOid ?? "none";
      const data: MainHoldData = { kind: "main_hold", reason: verdict.reason };
      out.push({
        dedupeKey: `${MAIN_HOLD_KEY_PREFIX}${verdict.link?.id ?? task.id}:${head}:${hashOf(verdict.reason)}`,
        summary: `say why ${taskLabel(task)} can't merge into ${intoOf(task)} by itself`,
        taskId: task.id,
        data,
      });
      continue;
    }
    const { link, headOid, base } = verdict;
    const repo = repoOf(link);
    if (busy.has(repo) || taken.has(repo)) continue;
    const since = lastMerge.get(`${repo}#${base}`);
    if (since !== undefined && !(Date.parse(link.syncedAt ?? "") > since)) continue;
    const runs = services.sail.runsForTask(task.id, 200);
    const earlier = mainRuns(runs, link.id, headOid);
    if (earlier.settled || earlier.count >= MAIN_MERGE_ATTEMPTS) continue;
    if (awaitsApproval(link, runs, SAIL_MERGE_EPIC_PRS, earlier.key)) continue;
    // It keeps its turn while it waits to be tried again: one that builds on it doesn't go first.
    taken.add(repo);
    if (earlier.retryAt !== null && earlier.retryAt > now.getTime()) {
      wakeAt?.(earlier.retryAt);
      continue;
    }
    const data: MainMergeData = {
      kind: "main_merge",
      linkId: link.id,
      headOid,
      base,
      number: link.ref.number,
      attempt: earlier.count + 1,
    };
    out.push({
      dedupeKey: earlier.runs === 0 ? earlier.key : `${earlier.key}:${earlier.runs + 1}`,
      summary: `merge PR #${link.ref.number} of ${taskLabel(task)} into ${base}`,
      taskId: task.id,
      data,
      gitHost: link.ref.host,
    });
  }
  return out;
}

/** The notice for a flagged task only the user can unblock: flagged on the task, nothing tried. */
export function holdAction(task: TaskSummary, data: MainHoldData): ActionResult {
  return {
    status: "skipped",
    summary: `Ready to merge into ${intoOf(task)}, but Sail won't merge ${taskLabel(task)} by itself: ${data.reason}. Merge it yourself, or fix that.`,
    needsAttention: true,
  };
}

/**
 * Merges a flagged task's PR into its target, or the default branch, through merge_task_pr's path
 * (gitHosts.mergeAutoMergeTask), after checking again that it is still ready at the head the check saw. The switches are
 * asked again just before the merge, with the default branch as the host names it then. Then reads the repository's other flagged PRs again,
 * so the next merge there waits for their state after this one.
 */
export async function mainMergeAction(
  services: Services,
  gitHosts: GitHostActions,
  taskId: string,
  data: MainMergeData,
  actor: string,
): Promise<ActionResult> {
  const task = services.tasks.summary(taskId);
  const off = mergeSwitchOff(services, task, goesIntoDefault(task));
  if (off) return { status: "skipped", summary: `Didn't merge PR #${data.number}: ${off}`, output: RECHECK };
  const verdict = autoMergeVerdict(services, task, Date.now());
  if (verdict.kind !== "ready") {
    return { status: "skipped", summary: `Didn't merge PR #${data.number}: ${verdict.reason}`, output: RECHECK };
  }
  if (verdict.link.id !== data.linkId || verdict.headOid !== data.headOid) {
    return {
      status: "skipped",
      deferred: "head_moved",
      summary: `PR #${data.number} moved on before the merge`,
      output: RECHECK,
    };
  }
  let method: string;
  let already = false;
  try {
    ({ method, alreadyMerged: already = false } = await gitHosts.mergeAutoMergeTask(
      task.id,
      {
        expectedHeadOid: data.headOid,
        via: "Sail's Merge ready PRs",
        mayMerge: (toDefault) => mergeSwitchOff(services, services.tasks.summary(taskId), toDefault),
      },
      actor,
    ));
  } catch (error) {
    if (error instanceof MergeTargetError) {
      return {
        status: "failed",
        error: `Sail refused to merge PR #${data.number}: ${error.message}`,
        needsAttention: true,
      };
    }
    const message = messageOf(error);
    // The task's own refusal: something changed between the re-check and the merge. The next pass looks again.
    if (error instanceof AppError && message.startsWith("Didn't merge")) {
      return { status: "skipped", summary: message, output: RECHECK };
    }
    // The merge refreshed the link before it failed: when the task now has a reason to wait (an approval GitHub
    // requires, say, which the host's own blocked refusal doesn't name), that is a re-check, not the user's.
    const after = autoMergeVerdict(services, services.tasks.summary(task.id), Date.now());
    if (after.kind === "wait") {
      return { status: "skipped", summary: `Didn't merge PR #${data.number}: ${after.reason}`, output: RECHECK };
    }
    // A required approval GitHub's read didn't show: wait for the reviewer (awaitsApproval), flagging only the last try.
    if (NEEDS_APPROVAL.test(message) && data.attempt < MAIN_MERGE_ATTEMPTS) {
      return {
        status: "skipped",
        summary: `Didn't merge PR #${data.number} into ${data.base} yet (try ${data.attempt} of ${MAIN_MERGE_ATTEMPTS}): it still needs an approving review (${message})`,
        output: approvalRefusal(services.links.get(verdict.link.id)),
      };
    }
    // The host's API limit ran out: the engine defers the run to the reset, using up no try.
    if (rateLimitOf(error)) throw error;
    const passing =
      (error instanceof AppError && error.code === "CONFLICT") || PASSING.test(message) || isTransientHostError(error);
    if (passing && data.attempt < MAIN_MERGE_ATTEMPTS) {
      return {
        status: "skipped",
        summary: `Couldn't merge PR #${data.number} yet (try ${data.attempt} of ${MAIN_MERGE_ATTEMPTS}): ${message}`,
        output: RETRY,
      };
    }
    return {
      status: "skipped",
      summary: `Ready to merge into ${intoOf(task)}: the git host didn't let Sail merge PR #${data.number} into ${data.base} (${message}). Merge it yourself.`,
      needsAttention: true,
    };
  }
  // The others' mergeability and checks may have changed with the base: read them now, not at the next poll.
  const repo = repoOf(verdict.link);
  const others = flagged(services.tasks.summaries({ projectId: task.projectId }))
    .flatMap((t) => t.links.filter(isPrLink))
    .filter((l) => l.id !== verdict.link.id && repoOf(l) === repo && l.snapshot?.state === "open");
  for (const link of others) await gitHosts.rereadPr(link);
  const done = already
    ? `PR #${data.number} was merged already`
    : `Merged PR #${data.number} into ${data.base} (${method})`;
  return { summary: done, output: { into: intoOf(task) } };
}
