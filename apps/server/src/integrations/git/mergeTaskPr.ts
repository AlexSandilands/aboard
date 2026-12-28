import {
  approvalBlock,
  approvalBlockReason,
  EPIC_BRANCH_PREFIX,
  taskLabel,
  taskTarget,
  pickMergeMethod,
  type MergeMethod,
  type TaskSummary,
} from "@repo/contracts";
import { headSeenSince, inOtherRepository, isPrLink, notMergeable, type PrLink } from "../../sail/mergeGate.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { GitHosts } from "./gitHosts.ts";
import { targetFrom } from "../../services/targets.ts";
import { AlreadyMergedError, type PrMerges } from "./prMerge.ts";

export interface MergeTaskPrResult {
  task: TaskSummary;
  number: number;
  url: string;
  base: string;
  method: MergeMethod;
  /** It turned out merged already, from elsewhere (AlreadyMergedError): the task is Done all the same. */
  alreadyMerged?: true;
}

const refuse = (task: TaskSummary, why: string) =>
  new AppError("VALIDATION", `Didn't merge ${taskLabel(task)}'s pull request: ${why}`);

/**
 * Where a task flagged for auto-merge stands, by the rules merge_task_pr and Merge ready PRs' Into main share:
 * - `ready`: its one open PR passes the gate (notMergeable) and nothing else is in the way;
 * - `wait`: something that passes by itself or by an agent's work (a review, checks, a conflict to fix, an approving
 *   review GitHub requires);
 * - `yours`: something only the user can settle (an account that can't merge, two open PRs, a fork, a PR into another
 *   branch than the task's target). `link` is the PR it is about, when there is one.
 */
export type AutoMergeVerdict =
  | { kind: "ready"; link: PrLink; headOid: string; base: string }
  | { kind: "wait"; reason: string; link: PrLink | null }
  | { kind: "yours"; reason: string; link: PrLink | null };

/** The verdict's reason when the signed-in account can't merge; merge_task_pr names the host in its refusal. */
const CANT_MERGE = "the signed-in account can't merge it";

/**
 * `canMerge`, when given, is the host's own answer to whether it may merge (GitHost.mergeAllowed) and stands in for the
 * snapshot's: the snapshot may be older than the app's current grant, which is what counts.
 */
export function autoMergeVerdict(
  services: Services,
  task: TaskSummary,
  now: number,
  canMerge?: boolean,
): AutoMergeVerdict {
  if (task.kind === "epic") return { kind: "yours", reason: "an epic has no pull request of its own", link: null };
  if (task.autoMerge !== true) {
    return {
      kind: "yours",
      reason:
        "this task checks with the user before it merges. Only they can change that (update_task checkWithUser: never); leave the merge to them unless they say so",
      link: null,
    };
  }
  const target = taskTarget(task);
  if (target.source === "epic") {
    return {
      kind: "yours",
      reason: `its epic delivers through ${target.branch}, and Sail merges its pull request there`,
      link: null,
    };
  }
  /** Where it goes, by name when somebody named it: only the host knows the default branch's for sure. */
  const into = target.branch ?? "the default branch";
  // Every PR not yet merged or closed, unpolled ones included, so a second open PR is never left behind.
  const unfinished = task.links.filter(
    (l): l is PrLink => isPrLink(l) && l.snapshot?.state !== "merged" && l.snapshot?.state !== "closed",
  );
  if (unfinished.length === 0) return { kind: "wait", reason: "it has no open pull request linked", link: null };
  if (unfinished.length > 1) {
    return {
      kind: "yours",
      reason: `it has ${unfinished.length} open pull requests linked; only a lone one is merged into ${into}`,
      link: null,
    };
  }
  const link = unfinished[0]!;
  const snapshot = link.snapshot;
  // Someone outside the repository controls a fork's head; the board merges none anywhere, least of all here.
  if (snapshot?.isCrossRepository === true) {
    return {
      kind: "yours",
      reason: `PR #${link.ref.number} comes from a fork; only branches from the repository itself are merged into ${into}`,
      link,
    };
  }
  const elsewhere = inOtherRepository(services, task, link);
  if (elsewhere) return { kind: "yours", reason: elsewhere, link };
  if (target.branch && snapshot?.baseRef && snapshot.baseRef !== target.branch) {
    return {
      kind: "yours",
      reason: `PR #${link.ref.number} goes into ${snapshot.baseRef}, but ${targetFrom(target)} is ${target.branch}. Change its base to that`,
      link,
    };
  }
  // With no target named, the base check is the host's: mergeIntoTarget then refuses any base but the default branch.
  const timing = { now, headSince: headSeenSince(link, services.links.prChanges([link.id]).get(link.id)) };
  const reason = notMergeable(
    services,
    task,
    link,
    target.branch ?? snapshot?.baseRef ?? "",
    services.sail.runsForTask(task.id, 200),
    timing,
  );
  if (reason) return { kind: "wait", reason, link };
  // notMergeable passed, so the snapshot is there with a head and a base.
  const { headOid, baseRef } = snapshot as { headOid: string; baseRef: string };
  // The host would refuse it (it isn't the default branch), as a failed merge that says nothing of the epic.
  if (!target.branch && baseRef.startsWith(EPIC_BRANCH_PREFIX)) {
    return {
      kind: "yours",
      reason: `PR #${link.ref.number} goes into ${baseRef}, but the task isn't in an epic that delivers through that branch`,
      link,
    };
  }
  // Before the review check: a PR that also needs an approval would otherwise hide this from the user as a wait.
  if ((canMerge ?? snapshot?.canMerge) === false) {
    return { kind: "yours", reason: CANT_MERGE, link };
  }
  // Waiting for an approval is how a PR normally ends, so it is a wait: no hold, no attention flag.
  if (snapshot?.reviewDecision === "review_required") {
    // Unresolved threads are often why it hasn't got one: a reviewer bot won't approve while they are open.
    const why = approvalBlockReason(approvalBlock(snapshot));
    return { kind: "wait", reason: `it still needs an approving review${why ? `, and ${why}` : ""}`, link };
  }
  return { kind: "ready", link, headOid, base: baseRef };
}

/**
 * merge_task_pr (docs/features/github-prs.md#merge_task_pr), and Merge ready PRs outside epics
 * (sail/automations/mergeIntoMain.ts): merges a task's one open PR into its target branch, or with none into the default
 * branch, the only way the board merges there without the user clicking. Only for a task the user flagged for
 * auto-merge, and only once autoMergeVerdict says it is ready. The host's fresh read then checks the PR still goes into
 * the task's target and still has the head that was checked (`expectedHeadOid` when the caller checked one earlier).
 * `mayMerge` is Sail's switches: why it may not merge, asked with whether the base is the default branch, as the host
 * says at that moment. The merge moves the task to Done. `via` names the caller in the task's note. A task a machine holds is merged here too, under the same
 * checks. `busy` (merge_task_pr's, not Sail's, whose own run is what is at work) refuses a task something is at work
 * on (mergeBusy.ts), with what that is.
 */
export async function mergeTaskPr(
  deps: {
    services: Services;
    merges: Pick<PrMerges, "mergeIntoTarget">;
    hosts: Pick<GitHosts, "resolve" | "forHost">;
    busy?: (taskId: string) => string | null;
  },
  taskId: string,
  input: {
    method?: MergeMethod | undefined;
    expectedHeadOid?: string;
    via?: string;
    mayMerge?: (toDefault: boolean) => string | null;
  },
  actor: string,
): Promise<MergeTaskPrResult> {
  const { services, merges, hosts } = deps;
  let task = services.tasks.summary(taskId);
  const now = Date.now();
  let verdict = autoMergeVerdict(services, task, now);
  // Only once the snapshot's checks pass (or only its account stops it), so a refusal never needs the host.
  const judged = verdict.kind === "ready" || verdict.reason === CANT_MERGE ? verdict.link : null;
  const host = judged ? hosts.forHost(judged.ref.host) : null;
  // The PR the host's answer is about: its grant is for that PR at that head into that base, and no other.
  const asked = judged
    ? { id: judged.id, headOid: judged.snapshot?.headOid ?? null, base: judged.snapshot?.baseRef ?? null }
    : null;
  const samePr = (v: { link: { id: string }; headOid: string; base: string }) =>
    !asked || (v.link.id === asked.id && v.headOid === asked.headOid && v.base === asked.base);
  let mayMerge: boolean | undefined;
  if (judged && host?.mergeAllowed) {
    mayMerge = (await host.mergeAllowed(judged.ref)) ?? undefined;
    // Judged again on the task as it is now: its owner may have switched auto-merge off while the host answered, or
    // the PR been replaced, which the answer isn't about.
    task = services.tasks.summary(taskId);
    verdict = autoMergeVerdict(services, task, now, mayMerge);
    if (verdict.kind === "ready" && !samePr(verdict)) {
      throw refuse(task, `its PR changed while ${host.definition.label} was asked whether it may merge it`);
    }
  }
  if (verdict.kind !== "ready") {
    if (verdict.reason === CANT_MERGE && verdict.link) {
      const label = (await hosts.resolve(verdict.link.ref.host))?.definition.label ?? "git host";
      throw refuse(task, `the signed-in ${label} account can't merge it`);
    }
    throw refuse(task, verdict.reason);
  }
  const { link, headOid, base: baseRef } = verdict;
  const busy = deps.busy?.(task.id);
  if (busy) throw refuse(task, `${busy}; merge it once that has finished`);
  if (input.expectedHeadOid && input.expectedHeadOid !== headOid) {
    throw refuse(task, `PR #${link.ref.number} moved on since it was checked`);
  }
  const allowed = link.snapshot?.mergeMethods ?? [];
  if (input.method && allowed.length > 0 && !allowed.includes(input.method)) {
    throw refuse(task, `the repository doesn't allow ${input.method} merges (it allows ${allowed.join(", ")})`);
  }
  const method = input.method ?? pickMergeMethod(allowed, null) ?? "merge";

  const via = input.via ?? "merge_task_pr";
  let already = false;
  let mergedInto = baseRef;
  try {
    await merges.mergeIntoTarget(link, {
      base: baseRef,
      headOid,
      method,
      // Judged once more after the host's last read, on this PR at this head: auto-merge switched off, or the task
      // gaining another PR or something at work, while the host answered stops the merge.
      stillAllowed: (toDefault) => {
        const current = services.tasks.summary(taskId);
        const off = input.mayMerge?.(toDefault);
        if (off) throw refuse(current, off);
        const again = autoMergeVerdict(services, current, Date.now(), mayMerge);
        if (again.kind !== "ready") throw refuse(current, again.reason);
        if (again.link.id !== link.id || again.headOid !== headOid || again.base !== baseRef || !samePr(again)) {
          throw refuse(current, `PR #${link.ref.number} changed while it was being merged`);
        }
        const busyNow = deps.busy?.(taskId);
        if (busyNow) throw refuse(current, `${busyNow}; merge it once that has finished`);
      },
    });
  } catch (error) {
    if (!(error instanceof AlreadyMergedError)) throw error;
    // Somebody may have changed its base first: merged elsewhere, it took the task's work nowhere it should go.
    const merged = services.links.get(link.id);
    const into = merged.kind === "pr" ? merged.snapshot : null;
    const current = services.tasks.summary(taskId);
    const target = taskTarget(current);
    if (target.branch && into?.baseRef && into.baseRef !== target.branch && into.baseRef !== into.defaultBranch) {
      throw refuse(
        current,
        `PR #${link.ref.number} was merged already, into ${into.baseRef}, but ${targetFrom(target)} is ${target.branch}`,
      );
    }
    already = true;
    mergedInto = into?.baseRef ?? baseRef;
  }

  services.tasks.addNote(
    task.id,
    already
      ? `PR #${link.ref.number} was merged already when ${via} came to merge it`
      : `Merged PR #${link.ref.number} into ${baseRef} (${method}) with ${via}: this task never checks with the user`,
    actor,
  );
  // The refreshed snapshot normally moves it; a failed refresh mustn't leave a merged task in Review.
  if (services.tasks.summary(task.id).status !== "done") services.tasks.move(task.id, { status: "done" }, actor);
  return {
    task: services.tasks.summary(task.id),
    number: link.ref.number,
    url: link.url,
    base: mergedInto,
    method,
    ...(already ? { alreadyMerged: true as const } : {}),
  };
}
