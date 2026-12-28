import { createHash } from "node:crypto";
import {
  taskLabel,
  taskTarget,
  SAIL_MERGE_EPIC_PRS,
  BRAND,
  describeCounts,
  prReviewOutput,
  reviewSlotOf,
  reviewerLabel,
  type PrReviewRunOutput,
  TASK_STATUSES,
  type SailRun,
  type TaskSummary,
  isOfRepository,
  lastMergeInto,
} from "@repo/contracts";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import { AlreadyMergedError, MergeTargetError } from "../../integrations/git/prMerge.ts";
import { messageOf } from "../../integrations/util.ts";
import { isTransientHostError, rateLimitOf } from "../../integrations/git/gitHost.ts";
import type { GitHostActions } from "../../integrations/git/gitHosts.ts";
import type { Services } from "../../services/types.ts";
import {
  approvalRefusal,
  awaitsApproval,
  checksWaitEnds,
  headSeenSince,
  isPrLink,
  mergeRetryAt,
  NEEDS_APPROVAL,
  notMergeable,
  type PrLink,
} from "../mergeGate.ts";
import { defineAutomation, type ActionResult, type Candidate } from "../types.ts";
import { holdAction, mainCandidates, mainMergeAction, type MainHoldData, type MainMergeData } from "./mergeIntoMain.ts";

export { SAIL_MERGE_EPIC_PRS };

interface MergeData {
  kind: "merge";
  linkId: string;
  headOid: string;
  branch: string;
  number: number;
  /** Which try at this head this is, from 1. */
  attempt: number;
}

/** Tries per PR head when a merge fails for a reason that may pass (a race, a network error), before asking the user. */
export const MERGE_ATTEMPTS = 3;

/** Earlier merge runs of this PR head; a retry only follows ones that ended without settling anything. */
export function mergeRuns(runs: readonly SailRun[], linkId: string, headOid: string) {
  const key = `merge:${linkId}:${headOid}`;
  const ofHead = runs.filter(
    (r) =>
      r.automation === SAIL_MERGE_EPIC_PRS && !r.dryRun && (r.dedupeKey === key || r.dedupeKey.startsWith(`${key}:`)),
  );
  return {
    key,
    runs: ofHead.length,
    // Tries that reached GitHub; a re-check that found a reason to wait doesn't use one up.
    count: ofHead.filter((r) => r.output?.recheck !== true).length,
    // Running, merged, flagged or refused: nothing more to try at this head.
    settled: ofHead.some((r) => !(r.status === "skipped" && r.output?.retry === true)),
    /** No sooner than this is it tried again, as the last try failed for a reason that may pass; null: at once. */
    retryAt: mergeRetryAt(ofHead),
  };
}

/** Merge failures that pass on their own besides GitHub's and the network's: a race with another merge or a push. */
const MERGE_RACE = /base branch was modified|head branch was modified|try again in a minute/i;

interface EpicPrData {
  kind: "open_pr" | "update_pr";
  branch: string;
  host: string;
  repo: string;
  /** The epic's PR link, when it has one (update). */
  linkId: string | null;
  body: string;
  /** The PR's title, set only when it is opened (open_pr). Absent in data queued before it existed. */
  title?: string;
}

/** On a skipped merge run: it settled nothing, so the head may be tried again. */
const RETRY = { retry: true };
/** A skip from the re-check before the merge: nothing was tried, so it doesn't count as a try. */
const RECHECK = { retry: true, recheck: true };

/** The task's PRs that go into the branch: polled, from origin (not a fork), with the branch as their base. */
export const prsInto = (task: TaskSummary, branch: string): PrLink[] =>
  task.links.filter(
    (l): l is PrLink => isPrLink(l) && l.snapshot?.baseRef === branch && l.snapshot.isCrossRepository !== true,
  );

const STATUS_LABEL = Object.fromEntries(TASK_STATUSES.map((s) => [s.value, s.label])) as Record<
  TaskSummary["status"],
  string
>;

const RESOLUTION: Record<NonNullable<TaskSummary["resolution"]>, string> = {
  completed: "closed as done elsewhere",
  duplicate: "closed as a duplicate",
  wont_do: "closed as won't do",
};

/** One task's line: its state, its PRs into the branch and what their reviews said. */
function taskLine(task: TaskSummary, branch: string, runs: readonly SailRun[]): string {
  const done = task.status === "done";
  const state = task.resolution ? RESOLUTION[task.resolution] : STATUS_LABEL[task.status];
  const parts = [`${taskLabel(task)} ${task.title.replace(/\s+/g, " ")}`, state];
  for (const link of prsInto(task, branch)) {
    // Each reviewer's newest review, in the order they first reviewed.
    const latest = new Map<string, PrReviewRunOutput>();
    for (const run of [...runs].reverse()) {
      const out = prReviewOutput(run);
      if (!out || out.linkId !== link.id) continue;
      const slot = reviewSlotOf(out);
      const was = latest.get(slot);
      if (!was || out.round >= was.round) latest.set(slot, out);
    }
    const several = latest.size > 1;
    const review = [...latest.values()]
      .map(
        (r) =>
          `, Sail review${several ? ` (${reviewerLabel(r.reviewer) ?? reviewSlotOf(r)})` : ""} round ${r.round}: ${describeCounts(r.counts)}`,
      )
      .join("");
    parts.push(`[PR #${link.ref.number}](${link.url}) ${link.snapshot?.state ?? "not polled"}${review}`);
  }
  if (task.review) {
    const open = task.review.open.blocking + task.review.open.major;
    parts.push(
      `local review ${task.review.state} after ${task.review.round} round(s)${open > 0 ? `, ${open} blocking/major open` : ""}`,
    );
  }
  return `- [${done ? "x" : " "}] ${parts.join(" · ")}`;
}

/**
 * The epic PR's description: what the epic is, how it is delivered, and every task with its PR and reviews. It holds
 * no times, so it only changes when something in it does (its hash is in the update's dedupe key).
 */
export function epicPrBody(
  epic: TaskSummary,
  children: readonly TaskSummary[],
  runsOf: (taskId: string) => readonly SailRun[],
): string {
  const branch = epic.integrationBranch ?? "";
  const counted = children.filter((c) => c.archivedAt === null);
  const done = counted.filter((c) => c.status === "done").length;
  return [
    `Epic ${taskLabel(epic)} "${epic.title}", delivered through the integration branch \`${branch}\`.`,
    "",
    `📋 ${BRAND.name} Sail merges each task's pull request into \`${branch}\` once its reviews are finished and its checks pass, and keeps this description current. It never merges this pull request: that is yours, once you're happy with the whole epic.`,
    "",
    `## Tasks (${done} of ${counted.length} done)`,
    "",
    ...counted
      .slice()
      .sort((a, b) => a.number - b.number)
      .map((c) => taskLine(c, branch, runsOf(c.id))),
  ].join("\n");
}

export interface ConventionalHeader {
  type: string;
  scope: string | null;
  breaking: boolean;
  subject: string;
}

/** config-conventional's type-enum: a header with any other type fails commitlint, so it doesn't count as conventional. */
const TYPES = new Set(["build", "chore", "ci", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"]);

/** `type(scope)!: subject`, the header shape of config-conventional. Null for anything else. */
export function parseConventionalHeader(title: string): ConventionalHeader | null {
  const match = /^([a-z]+)(?:\(([^()\s][^()]*)\))?(!)?: (\S.*)$/.exec(title.trim());
  if (!match || !TYPES.has(match[1]!)) return null;
  return { type: match[1]!, scope: match[2] ?? null, breaking: match[3] === "!", subject: match[4]!.trim() };
}

/** commitlint's header-max-length in config-conventional. */
const HEADER_MAX = 100;

/** The type that stands for a set of children: feat, else fix, else the most common (ties go to the first of the epic's tasks). */
function dominantType(types: readonly string[]): string {
  if (types.includes("feat")) return "feat";
  if (types.includes("fix")) return "fix";
  const counts = new Map<string, number>();
  for (const t of types) counts.set(t, (counts.get(t) ?? 0) + 1);
  let best = types[0]!;
  for (const [t, n] of counts) if (n > counts.get(best)!) best = t;
  return best;
}

/**
 * Lowercases the first word when it starts with a capital: config-conventional's subject-case rejects a subject whose
 * first character is upper case, so `GitHub sync` and `API keys` become `github sync` and `api keys`.
 */
function lowerFirst(subject: string): string {
  const [word = ""] = subject.split(" ");
  return /^\p{Lu}/u.test(word) ? word.toLowerCase() + subject.slice(word.length) : subject;
}

/** The epic's title as a commit subject: whitespace collapsed, no trailing period, first word lowercased. */
const subjectOf = (title: string) => lowerFirst(title.replace(/\s+/g, " ").trim().replace(/\.+$/, ""));

function header(type: string, scope: string | null, breaking: boolean, subject: string): string {
  const prefix = `${type}${scope ? `(${scope})` : ""}${breaking ? "!" : ""}: `;
  return prefix + cut(subject, HEADER_MAX - prefix.length);
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const clipped = text.slice(0, max - 1);
  const space = clipped.lastIndexOf(" ");
  return `${(space > max / 2 ? clipped.slice(0, space) : clipped).trimEnd()}…`;
}

/**
 * The title for the epic's PR. When any merged child PR has a Conventional Commits title the repo lints PR titles, so
 * the epic's gets one too (no epic number: a `#N` in the squash commit would link to the repo's issue #N). Otherwise
 * `Epic #N: <title>`.
 */
export function epicPrTitle(epic: Pick<TaskSummary, "number" | "title">, childPrTitles: readonly string[]): string {
  const children = childPrTitles.flatMap((t) => parseConventionalHeader(t) ?? []);
  if (children.length === 0) return `Epic ${taskLabel(epic)}: ${epic.title}`;

  // An epic already titled as a header keeps its parts; its subject gets the same clean-up as a built one.
  const own = parseConventionalHeader(epic.title.replace(/\s+/g, " "));
  if (own && subjectOf(own.subject)) return header(own.type, own.scope, own.breaking, subjectOf(own.subject));

  const type = dominantType(children.map((c) => c.type));
  const scopes = new Set(children.map((c) => c.scope));
  const scope = scopes.size === 1 ? [...scopes][0]! : null;
  const breaking = children.some((c) => c.breaking);
  // A title of nothing but periods leaves no subject: keep the plain title rather than an empty header.
  const subject = subjectOf(epic.title);
  if (!subject) return `Epic ${taskLabel(epic)}: ${epic.title}`;
  return header(type, scope, breaking, subject);
}

const hashOf = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 12);

/**
 * The epic's own PR from its branch among `links`, its PRs of its project's repository: one whose head is the branch, or
 * (before its first poll) any PR linked on it. The one still open when there are several. A branch that existed already
 * merges more than once: only its PRs into the default branch are the epic's, and one that was closed, or merged before
 * the last of the epic's work went in, needs a next one, so it counts as none.
 */
const epicPrLink = (epic: TaskSummary, branch: string, links: readonly PrLink[]): PrLink | "unpolled" | null => {
  const adopted = epic.integrationBranchAdopted === true;
  const prs = links.filter((l) => !l.snapshot?.isCrossRepository);
  const from = prs.filter(
    ({ snapshot }) =>
      snapshot?.headRef === branch &&
      (!adopted || (snapshot.baseRef === snapshot.defaultBranch && snapshot.state !== "closed")),
  );
  const own =
    from.find((l) => l.snapshot?.state === "open" || l.snapshot?.state === "draft") ?? from.at(adopted ? -1 : 0);
  if (own && adopted && own.snapshot?.state === "merged" && !epic.integrationMerge?.merged) {
    return prs.some((l) => !l.snapshot) ? "unpolled" : null;
  }
  if (own) return own;
  return prs.some((l) => !l.snapshot) ? "unpolled" : null;
};

/** On the run that opened an epic's PR: which one, so Sail only ever writes the description of a PR it opened itself. */
const OPENED_PR = "openedPr";

/**
 * Whether Sail keeps the PR's description. On a branch the board made it does; from a branch that existed already the
 * PR may be somebody else's, with words of their own, so only when Sail opened it.
 */
const describesPr = (services: Services, epic: TaskSummary, url: string): boolean =>
  !epic.integrationBranchAdopted ||
  services.sail
    .runsForTask(epic.id, 500)
    .some((r) => r.automation === SAIL_MERGE_EPIC_PRS && r.status === "succeeded" && r.output?.[OPENED_PR] === url);

const schema = z.object({ intoMain: z.boolean() });
type MergeReadyConfig = z.infer<typeof schema>;

/**
 * Merge ready PRs (docs/guide/sail.md#merge-ready-prs; the key is still merge_epic_prs from when it only merged
 * into epic branches). Three targets:
 * - Into epic branches, always on with it: for each epic delivered through an integration branch, merges a task's PR
 *   into the branch once `notMergeable` finds nothing in the way, with a merge commit if the repository allows one,
 *   else a squash, else a rebase (mergeIntoEpicBranch). Once per PR and head commit. A PR waiting for an approving
 *   review waits, flagging nothing; any other refusal from GitHub puts "Ready to merge into the epic branch" on the
 *   task and notifies. The merge moves the task
 *   to Done, which unblocks what waits on it. It also opens a draft PR from the branch into the default branch once a
 *   task has merged, links it on the epic, and keeps its description listing the tasks. It never merges that PR.
 * - Into a target branch somebody named for the task or its project (contracts' `taskTarget`), always on with it: tasks
 *   set to never check with the user (`autoMerge`), through merge_task_pr's own rules and merge (mergeIntoMain.ts), one PR at a time per
 *   repository.
 * - Into main, with `intoMain` on (off by default): the same for tasks that go into the repository's default branch,
 *   whether nobody named a branch or somebody named that one.
 */
export const mergeEpicPrs = defineAutomation({
  key: SAIL_MERGE_EPIC_PRS,
  title: "Merge ready PRs",
  description:
    "Merges a task's PR once it's reviewed, green and mergeable: into its epic's branch when the epic has one, and for tasks that never check with you, into their target branch, or into main if you switch that on.",
  needsAgent: false,
  needsRepo: true,
  group: "prs",
  schema,
  fields: [
    {
      key: "intoMain",
      label: "Into main",
      kind: "boolean",
      tier: "essential",
      help: "Only tasks that never check with you. Off by default.",
      info: "Also merges the PRs of tasks whose Check with me is Never into main, the default branch, once they're ready, one at a time per repository. Off: only epic branches, and other target branches somebody set. A task whose target branch is main needs this on too.",
    },
  ],
  defaults: { intoMain: false } satisfies MergeReadyConfig,
  // Into main is read per task (mergeSwitchOff), so an epic's own setting counts as well as the project's.
  check: ({ services, projects, now, wakeAt }) =>
    projects.flatMap(({ project }): Candidate[] => {
      const tasks = services.tasks.summaries({ projectId: project.id });
      return [...mainCandidates(services, tasks, now, wakeAt), ...intoEpicBranches(services, tasks, now, wakeAt)];
    }),
  act: async (candidate, { services, gitHosts, actor }): Promise<ActionResult> => {
    const data = candidate.data as MergeData | EpicPrData | MainMergeData | MainHoldData;
    if (data.kind === "main_merge") return mainMergeAction(services, gitHosts, candidate.taskId!, data, actor);
    if (data.kind === "main_hold") return holdAction(services.tasks.summary(candidate.taskId!), data);
    return actEpic(candidate, data, { services, gitHosts, actor });
  },
});

/**
 * Into epic branches' candidates in one project: task merges, then the epic's PR to open or describe. A machine holds
 * tasks whose epic is only a reference to the board's, which no list has: it merges them, and the epic's PR stays with
 * the board, which has all of the epic's tasks.
 */
function intoEpicBranches(
  services: Services,
  tasks: readonly TaskSummary[],
  now: Date,
  wakeAt?: (at: number) => void,
): Candidate[] {
  const listed = tasks.filter((t) => t.kind === "epic");
  const listedIds = new Set(listed.map((e) => e.id));
  const elsewhere = new Set(
    tasks.flatMap((t) => (t.integrationBranch && t.parent && !listedIds.has(t.parent.id) ? [t.parent.id] : [])),
  );
  return [...listed, ...[...elsewhere].map((id) => services.tasks.summary(id))].flatMap((epic): Candidate[] => {
    const branch = epic.integrationBranch;
    if (!branch || epic.archivedAt !== null) return [];
    const children = tasks.filter((t) => t.parent?.id === epic.id);
    const runs = new Map(children.map((c) => [c.id, services.sail.runsForTask(c.id, 200)]));
    const runsOf = (id: string) => runs.get(id) ?? [];
    const changes = services.links.prChanges(children.flatMap((c) => prsInto(c, branch).map((l) => l.id)));

    const merges = children.flatMap((task) =>
      // A task with a target branch of its own goes there instead, by its own switch (mergeIntoMain.ts).
      (taskTarget(task).source === "epic" ? prsInto(task, branch) : []).flatMap((link): Candidate[] => {
        const timing = { now: now.getTime(), headSince: headSeenSince(link, changes.get(link.id)) };
        if (notMergeable(services, task, link, branch, runsOf(task.id), timing) !== null) {
          const until = checksWaitEnds(services, link, timing.now, timing.headSince);
          if (until !== null) wakeAt?.(until);
          return [];
        }
        const earlier = mergeRuns(runsOf(task.id), link.id, link.snapshot!.headOid!);
        if (awaitsApproval(link, runsOf(task.id), SAIL_MERGE_EPIC_PRS, earlier.key)) return [];
        if (earlier.settled || earlier.count >= MERGE_ATTEMPTS) return [];
        if (earlier.retryAt !== null && earlier.retryAt > timing.now) {
          wakeAt?.(earlier.retryAt);
          return [];
        }
        const data: MergeData = {
          kind: "merge",
          linkId: link.id,
          headOid: link.snapshot!.headOid!,
          branch,
          number: link.ref.number,
          attempt: earlier.count + 1,
        };
        return [
          {
            dedupeKey: earlier.runs === 0 ? earlier.key : `${earlier.key}:${earlier.runs + 1}`,
            summary: `merge PR #${link.ref.number} of ${taskLabel(task)} into ${branch}`,
            taskId: task.id,
            data,
            gitHost: link.ref.host,
          },
        ];
      }),
    );

    if (!listedIds.has(epic.id)) return merges;

    // The project's repository alone: a branch of another one may have the same name.
    const { repository } = services.projects.get(epic.projectId);
    const ofProject = (l: PrLink) => repository != null && isOfRepository(l.ref, repository);
    const epicPrs = epic.links.filter((l): l is PrLink => isPrLink(l) && ofProject(l));
    // The epic's PR waits for something to collect: the first task merged into the branch.
    const merged = children.flatMap((c) =>
      prsInto(c, branch).filter((l) => l.snapshot?.state === "merged" && ofProject(l)),
    );
    const first = merged[0];
    if (!first) return merges;
    const own = epicPrLink(epic, branch, epicPrs);
    if (own === "unpolled") return merges;
    if (own && own.snapshot?.state !== "open" && own.snapshot?.state !== "draft") return merges;
    if (own && !describesPr(services, epic, own.url)) return merges;
    const lastIn = epic.integrationBranchAdopted ? lastMergeInto(branch, merged) : null;
    const closed = epicPrs.filter((l) => l.snapshot?.state === "closed" && l.snapshot.headRef === branch);
    // One Sail opened and somebody closed was closed on purpose: no other before there is more work to take along.
    const refused = closed.some(
      (l) => describesPr(services, epic, l.url) && lastIn !== null && Date.parse(l.createdAt) >= Date.parse(lastIn),
    );
    if (!own && epic.integrationBranchAdopted && refused) return merges;
    const body = epicPrBody(epic, children, runsOf);
    const data: EpicPrData = {
      kind: own ? "update_pr" : "open_pr",
      branch,
      host: first.ref.host,
      repo: first.ref.repo,
      linkId: own ? own.id : null,
      body,
      ...(own
        ? {}
        : {
            title: epicPrTitle(
              epic,
              merged.map((l) => l.snapshot?.title ?? ""),
            ),
          }),
    };
    const upkeep: Candidate = own
      ? {
          dedupeKey: `epic-pr-body:${own.id}:${hashOf(body)}`,
          summary: `update the description of epic ${taskLabel(epic)}'s PR #${own.ref.number}`,
          taskId: epic.id,
          data,
        }
      : {
          // With the merged count, or the last merge into a branch that existed already, whose PRs come one after
          // another, and how many of those were closed: so a failed attempt is tried again after the next merge, and a
          // PR somebody closed is followed by the one open instead of it, or a new one.
          dedupeKey: `epic-pr:${epic.id}:${branch}:${epic.integrationBranchAdopted ? `${lastIn}${closed.length > 0 ? `:${closed.length}` : ""}` : merged.length}`,
          summary: `open a draft PR from ${branch} for epic ${taskLabel(epic)}`,
          taskId: epic.id,
          data,
        };
    return [...merges, upkeep];
  });
}

/** Into epic branches' action: a task's merge into the branch, or the epic's PR opened or described. */
async function actEpic(
  candidate: Candidate,
  data: MergeData | EpicPrData,
  { services, gitHosts, actor }: { services: Services; gitHosts: GitHostActions; actor: string },
): Promise<ActionResult> {
  if (data.kind === "merge") {
    const task = services.tasks.summary(candidate.taskId!);
    const link = task.links.find((l): l is PrLink => l.id === data.linkId && isPrLink(l));
    if (!link) return { status: "skipped", summary: "The PR link was removed" };
    // Re-checked on the latest state: a push, a new finding or the epic switching back since the check.
    const target = taskTarget(task);
    if (target.source !== "epic" || target.branch !== data.branch) {
      return { status: "skipped", summary: `${taskLabel(task)} no longer goes into ${data.branch}` };
    }
    if (link.snapshot?.headOid !== data.headOid) {
      return { status: "skipped", deferred: "head_moved", summary: `PR #${data.number} moved on before the merge` };
    }
    const timing = {
      now: Date.now(),
      headSince: headSeenSince(link, services.links.prChanges([link.id]).get(link.id)),
    };
    const runs = services.sail.runsForTask(task.id, 200);
    const reason = notMergeable(services, task, link, data.branch, runs, timing);
    // Something changed since the check; the next pass looks again.
    if (reason) return { status: "skipped", summary: `Didn't merge PR #${data.number}: ${reason}`, output: RECHECK };
    if (link.snapshot.reviewDecision === "review_required") {
      return {
        status: "skipped",
        summary: `Didn't merge PR #${data.number}: it still needs an approving review`,
        output: RECHECK,
      };
    }
    let method: string;
    try {
      ({ method } = await gitHosts.mergeIntoEpicBranch(link, { base: data.branch, headOid: data.headOid }));
    } catch (error) {
      // Merged meanwhile from elsewhere (a machine's Sail, the user): the refresh that found it moved the task on.
      if (error instanceof AlreadyMergedError) return { summary: `PR #${data.number} was merged already` };
      if (error instanceof MergeTargetError) {
        return {
          status: "failed",
          error: `Sail refused to merge PR #${data.number}: ${error.message}`,
          needsAttention: true,
        };
      }
      const message = messageOf(error);
      // Waiting for an approval is how a PR normally ends: no flag. The next try waits for the PR to change on GitHub
      // (awaitsApproval, from the link as the merge's refresh left it); the last one still flags.
      if (NEEDS_APPROVAL.test(message) && data.attempt < MERGE_ATTEMPTS) {
        return {
          status: "skipped",
          summary: `Didn't merge PR #${data.number} into ${data.branch} yet (try ${data.attempt} of ${MERGE_ATTEMPTS}): it still needs an approving review (${message})`,
          output: approvalRefusal(services.links.get(link.id)),
        };
      }
      // The host's API limit ran out: the engine defers the run to the reset, using up no try.
      if (rateLimitOf(error)) throw error;
      // The merge refreshed the link before it failed. When the task now has a reason to wait (a required approval, say,
      // which the board's own refusal on a branch it didn't make doesn't name), that is a re-check, not the user's.
      const after = services.tasks.summary(task.id);
      const fresh = after.links.find((l): l is PrLink => l.id === link.id && isPrLink(l));
      const wait =
        fresh?.snapshot?.reviewDecision === "review_required"
          ? "it still needs an approving review"
          : fresh && notMergeable(services, after, fresh, data.branch, services.sail.runsForTask(task.id, 200), timing);
      if (wait) return { status: "skipped", summary: `Didn't merge PR #${data.number}: ${wait}`, output: RECHECK };
      // A race (another PR just merged into the branch, a push) or a network error may pass: try again in a minute (`mergeRetryAt`).
      const passing =
        (error instanceof AppError && error.code === "CONFLICT") ||
        MERGE_RACE.test(message) ||
        isTransientHostError(error);
      if (passing && data.attempt < MERGE_ATTEMPTS) {
        return {
          status: "skipped",
          summary: `Couldn't merge PR #${data.number} yet (try ${data.attempt} of ${MERGE_ATTEMPTS}): ${message}`,
          output: RETRY,
        };
      }
      // Any other refusal (a rule the board can't see), or tries used up: the user can still merge it by hand.
      return {
        status: "skipped",
        summary: `Ready to merge into the epic branch: GitHub didn't let Sail merge PR #${data.number} into ${data.branch} (${message}). Merge it yourself.`,
        needsAttention: true,
      };
    }
    return { summary: `Merged PR #${data.number} into ${data.branch} (${method})` };
  }

  const epic = services.tasks.summary(candidate.taskId!);
  if (epic.integrationBranch !== data.branch) {
    return { status: "skipped", summary: `Epic ${taskLabel(epic)} no longer delivers through ${data.branch}` };
  }
  if (data.kind === "open_pr") {
    const pr = await gitHosts.ensureEpicPr({
      host: data.host,
      repo: data.repo,
      head: data.branch,
      title: data.title ?? `Epic ${taskLabel(epic)}: ${epic.title}`,
      body: data.body,
    });
    services.links.add(epic.id, { value: pr.url }, actor);
    if (!pr.created && describesPr(services, epic, pr.url)) {
      await gitHosts.setPrBody({ host: data.host, repo: data.repo, number: pr.number }, data.body);
    }
    return {
      ...(pr.created ? { output: { [OPENED_PR]: pr.url } } : {}),
      summary: `${pr.created ? "Opened draft" : "Linked"} PR #${pr.number} from ${data.branch} for epic ${taskLabel(epic)}`,
    };
  }
  const link = epic.links.find((l): l is PrLink => l.id === data.linkId && isPrLink(l));
  if (!link) return { status: "skipped", summary: "The epic's PR link was removed" };
  if (!describesPr(services, epic, link.url)) {
    return { status: "skipped", summary: `PR #${link.ref.number}'s description isn't Sail's to change` };
  }
  await gitHosts.setPrBody(link.ref, data.body);
  return { summary: `Updated the description of PR #${link.ref.number}` };
}
