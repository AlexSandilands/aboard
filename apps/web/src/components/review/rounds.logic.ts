import {
  combinedKey,
  FINDING_SEVERITIES,
  isNamedTarget,
  isRetried,
  parseTaskPrRunKey,
  pointsToFix,
  prReviewOutput,
  REVIEW_ROUNDS_USED_UP,
  reviewBadgeLabel,
  reviewHoldsFor,
  reviewSlotOf,
  SAIL_ACTIVE_STATUSES,
  SAIL_REVIEW_PRS,
  signedOffOn,
  taskTarget,
  unretiredKey,
  withSignOffs,
  type PrReviewRunOutput,
  type ReviewedBase,
  type SailRun,
  type SeverityCounts,
  type TaskDetail,
  type TargetFields,
  type TaskReview,
} from "@repo/contracts";
import type { RowTone } from "~/components/shared/OneRow";
import { dismissableRun, runStatusLabel } from "~/components/sail/sail.logic";
import { signOffAsks } from "~/components/task/signOff.logic";
import { hasOpenGating, reviewBadgeVariant } from "./review.logic";

// The task's rounds of review, local ones and Sail's of its pull requests, as the Reviews section lists them.

/** What a run is about in the Reviews section; null for one that stays in the Sail section's Runs. */
function reviewRunKey(run: SailRun): { linkId: string; headOid: string; slotId: string | null } | null {
  // A preview reviewed nothing.
  if (run.automation !== SAIL_REVIEW_PRS || run.dryRun) return null;
  const key = parseTaskPrRunKey(unretiredKey(run.dedupeKey));
  if (key) return { linkId: key.linkId, headOid: key.headOid, slotId: key.kind === "review" ? key.slotId : null };
  const output = prReviewOutput(run);
  return output && { linkId: output.linkId, headOid: output.headOid, slotId: reviewSlotOf(output) };
}

/**
 * The task's runs in the two places that list them: each run is in exactly one. Both keep the order given. With the
 * Reviews section hidden in Customize sections, the Sail section lists them all, or the reviews would be nowhere.
 */
export function splitRuns(runs: readonly SailRun[], reviewsShown: boolean): { reviews: SailRun[]; others: SailRun[] } {
  if (!reviewsShown) return { reviews: [], others: [...runs] };
  return {
    reviews: runs.filter((run) => reviewRunKey(run) !== null),
    others: runs.filter((run) => reviewRunKey(run) === null),
  };
}

/** The review run behind the task's Sail flag; null when there is no flag, or it is about another run. */
export function flaggedReview(runs: readonly SailRun[], attention: TaskDetail["attention"]): SailRun | null {
  const run = dismissableRun(runs, attention);
  return run && reviewRunKey(run) ? run : null;
}

export interface LocalRound {
  kind: "local";
  id: string;
  /** When it was opened, which places it among the others. */
  at: string;
  /** No later round of its kind (for a pull request, of that one) has replaced it. */
  newest: boolean;
  review: TaskReview;
}

/** One reviewer at one commit of a pull request. */
export interface ReviewerAttempt {
  slotId: string;
  run: SailRun;
  /** Its verdict, without what the user signed off since; null while it has none. */
  output: PrReviewRunOutput | null;
  /** The branch `output` was read against, when the pull request goes into another now: it has to review that again. */
  outdated: string | null;
  /** Its other runs at this commit, newest first: ones that were retried, or that waited. */
  others: SailRun[];
  /** Which of its own rounds this is, as each reviewer has its own limit; null when it used none. */
  round: number | null;
  /** Null when no review of its own has said. */
  maxRounds: number | null;
}

/** Every review of one pull request at one commit. */
export interface PrRound {
  kind: "pr";
  id: string;
  at: string;
  newest: boolean;
  linkId: string;
  headOid: string;
  /** The round all its reviewers are on; null when they are on different ones, or none used or kept one. */
  round: number | null;
  /** The limit all of them have; null when they differ, or one of them has none known. */
  maxRounds: number | null;
  /** The verdict this one repeats, when no reviewer had to look again. */
  carried: { from: string; baseRef: string | null } | null;
  reviewers: ReviewerAttempt[];
  /** The runs that handed several reviewers' reviews on, newest first. */
  handoffs: SailRun[];
}

export type ReviewRound = LocalRound | PrRound;

export const isActive = (run: SailRun) => SAIL_ACTIVE_STATUSES.includes(run.status);
const isUsedUp = (run: SailRun) => run.output?.[REVIEW_ROUNDS_USED_UP] === true;

type Rounds = Pick<ReviewerAttempt, "round" | "maxRounds">;

/** `runs` are one reviewer's at one commit, newest first, and `before` where its earlier commits left it. */
function attempt(
  slotId: string,
  runs: SailRun[],
  signedOff: ReadonlySet<string>,
  base: ReviewedBase | undefined,
  before: Rounds | undefined,
): ReviewerAttempt {
  // A try that stopped short without a verdict (GitHub was down, the branch moved) doesn't take back an earlier one,
  // unless the pull request goes into another branch since: that verdict was on another diff.
  // The other way round, one on an earlier branch stands again once the pull request goes back there.
  const given = prReviewOutput(runs[0]!);
  const passedOver = given ? !reviewHoldsFor(given, base) : runs[0]!.status === "skipped" && !isUsedUp(runs[0]!);
  const standing = (r: SailRun) => {
    const verdict = prReviewOutput(r);
    return verdict !== null && reviewHoldsFor(verdict, base);
  };
  const run = (passedOver ? runs.find(standing) : undefined) ?? runs[0]!;
  const output = prReviewOutput(run);
  const { round, maxRounds } = output ?? nextRound(run, runs.map(prReviewOutput).find((o) => o !== null) ?? before);
  return {
    slotId,
    run,
    output: output && withSignOffs(output, signedOff),
    outdated: output && !reviewHoldsFor(output, base) ? (output.baseRef ?? "another branch") : null,
    others: runs.filter((r) => r !== run),
    round,
    maxRounds,
  };
}

/** The round of a review without a verdict: the one after its reviewer's last, which also had its limit. */
function nextRound(run: SailRun, last: Rounds | undefined): Rounds {
  const used = run.status !== "skipped" && !isRetried(run.dedupeKey);
  return { round: used ? (last?.round ?? 0) + 1 : null, maxRounds: last?.maxRounds ?? null };
}

/** What all of them have; null when they differ. */
const shared = (values: Array<number | null>): number | null =>
  values.every((value) => value === values[0]) ? (values[0] ?? null) : null;

type RoundsTask = Pick<TaskDetail, "reviews" | "signOffs" | "links"> & TargetFields;

/** Where the pull request goes now, as the server judges its reviews by; undefined when the board can't tell. */
function baseOf(task: RoundsTask, linkId: string): ReviewedBase | undefined {
  const link = task.links.find((l) => l.id === linkId);
  if (link?.kind !== "pr" || !link.snapshot?.baseRef) return undefined;
  return { ref: link.snapshot.baseRef, mustSay: isNamedTarget(taskTarget(task)) };
}

/** The commit a reviewer's verdict was kept from; null for one it gave on this commit. */
const keptFrom = ({ output }: ReviewerAttempt): string | null =>
  output?.basis === "carried" ? (output.carriedFrom ?? null) : null;

function prRounds(runs: readonly SailRun[], task: RoundsTask): PrRound[] {
  const groups = new Map<string, { linkId: string; headOid: string; slots: Map<string, SailRun[]>; all: SailRun[] }>();
  for (const run of runs) {
    const key = reviewRunKey(run);
    if (!key) continue;
    const id = `${key.linkId}:${key.headOid}`;
    const group = groups.get(id) ?? { ...key, slots: new Map<string, SailRun[]>(), all: [] };
    groups.set(id, group);
    group.all.push(run);
    if (key.slotId !== null) group.slots.set(key.slotId, [...(group.slots.get(key.slotId) ?? []), run]);
  }
  // The first of each link, as the groups are newest first.
  const newest = new Map([...groups].reverse().map(([id, { linkId }]) => [linkId, id]));
  const rounds: PrRound[] = [];
  // Each reviewer's last round of each pull request, reading oldest first: a review with no verdict doesn't say its own.
  const last = new Map<string, Rounds>();
  for (const [id, { linkId, headOid, slots, all }] of [...groups].reverse()) {
    // An older commit's reviews are history, wherever the pull request goes now.
    const base = newest.get(linkId) === id ? baseOf(task, linkId) : undefined;
    const signedOff = signedOffOn(task.signOffs, linkId);
    // Runs are newest first, and the reviewers were started in their own order.
    const reviewers = [...slots]
      .map(([slotId, own]) => attempt(slotId, own, signedOff, base, last.get(`${linkId}@${slotId}`)))
      .reverse();
    const counted = reviewers.filter((r) => r.round !== null);
    for (const { slotId, round, maxRounds } of counted) last.set(`${linkId}@${slotId}`, { round, maxRounds });
    // One line can say it for all of them only when they all kept a verdict of the same commit.
    const from = new Set(reviewers.map((r) => keptFrom(r)));
    const kept = from.size === 1 && !from.has(null) ? reviewers[0]!.output : null;
    rounds.push({
      kind: "pr",
      id,
      at: all[0]!.createdAt,
      newest: newest.get(linkId) === id,
      linkId,
      headOid,
      round: shared(counted.map((r) => r.round)),
      maxRounds: shared(counted.map((r) => r.maxRounds)),
      carried: kept?.carriedFrom ? { from: kept.carriedFrom, baseRef: kept.baseRef ?? null } : null,
      reviewers,
      handoffs: all.filter((run) => reviewRunKey(run)?.slotId === null),
    });
  }
  return rounds.reverse();
}

/** Every round of review the task has had, newest first. `runs` are all its runs, newest first. */
export function reviewRounds(task: RoundsTask, runs: readonly SailRun[]): ReviewRound[] {
  const local = task.reviews
    .map((review, i): LocalRound => ({
      kind: "local",
      id: review.id,
      at: review.createdAt,
      newest: i === task.reviews.length - 1,
      review,
    }))
    .reverse();
  // Both are newest first already, so rounds made in the same moment keep their order.
  return [...prRounds(runs, task), ...local].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

// ── How a round went ─────────────────────────────────────────────────────

export type RoundMark = "clean" | "issues" | "failed" | "going" | "waiting" | "skipped";

export interface RoundState {
  word: string;
  tone: RowTone;
  mark: RoundMark;
}

type StateTask = Pick<TaskDetail, "review" | "attention" | "awaitsSignOff" | "links" | "notMerging" | "status">;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The issues Fix PRs has to do with: the points for the user are counted as blocking too, and said on their own. */
export function issueCounts(output: Pick<PrReviewRunOutput, "counts">, asked: number): SeverityCounts {
  return { ...output.counts, blocking: Math.max(0, output.counts.blocking - asked) };
}

/** How many points the reviewer had for the user, signed off or not: those that count as blocking. */
const askedOf = (run: SailRun): number => prReviewOutput(run)?.requests ?? 0;

/** The issues of all of a round's reviews. */
function roundCounts(round: PrRound): SeverityCounts {
  const total: SeverityCounts = { blocking: 0, major: 0, minor: 0, nit: 0 };
  for (const { run, output, outdated } of round.reviewers) {
    if (!output || outdated) continue;
    const counts = issueCounts(output, askedOf(run));
    for (const severity of FINDING_SEVERITIES) total[severity] += counts[severity];
  }
  return total;
}

const BADGE_TONE = { info: "info", warning: "warning", error: "error", success: "success", outline: "muted" } as const;

function localState({ review, newest }: LocalRound, badge: StateTask["review"]): RoundState {
  switch (review.status) {
    case "pending":
      return { word: "Waiting for a reviewer", tone: "info", mark: "waiting" };
    case "running":
      return { word: "Reviewing", tone: "info", mark: "going" };
    case "stalled":
      return { word: "Needs review", tone: newest ? "warning" : "muted", mark: "waiting" };
    case "failed":
      return { word: "Review failed", tone: newest ? "error" : "muted", mark: "failed" };
    case "submitted": {
      // These say more than the round's own findings do: that no round is left, or that one is to come.
      if (newest && badge && (badge.state === "stuck" || badge.state === "fixed")) {
        const mark = badge.state === "stuck" ? "issues" : "clean";
        return { word: reviewBadgeLabel(badge), tone: BADGE_TONE[reviewBadgeVariant(badge)], mark };
      }
      const open = review.findings.filter((f) => f.status === "open").length;
      if (open > 0) {
        return { word: `${open} open`, tone: hasOpenGating(review.findings) ? "warning" : "muted", mark: "issues" };
      }
      return { word: review.findings.length > 0 ? "Settled" : "Clean", tone: "success", mark: "clean" };
    }
  }
}

/** A reviewer whose newest run at the commit has no verdict, and isn't going. */
function stoppedState(run: SailRun, current: boolean): RoundState {
  if (isRetried(run.dedupeKey)) return { word: "Retried", tone: "muted", mark: "waiting" };
  if (run.status === "failed") return { word: "Failed", tone: current ? "error" : "muted", mark: "failed" };
  if (isUsedUp(run)) return { word: "No rounds left", tone: current ? "warning" : "muted", mark: "waiting" };
  return { word: runStatusLabel(run), tone: "muted", mark: "skipped" };
}

/** How one reviewer did. `current`: what it found still stands, so it is coloured. */
export function reviewerState({ run, output, outdated }: ReviewerAttempt, current: boolean): RoundState {
  if (isActive(run)) {
    return run.status === "queued"
      ? { word: "Queued", tone: "info", mark: "waiting" }
      : { word: "Reviewing", tone: "info", mark: "going" };
  }
  if (!output) return stoppedState(run, current);
  if (outdated) return { word: "To review again", tone: "muted", mark: "waiting" };
  if (output.actionable > 0) return { word: "Issues", tone: current ? "warning" : "muted", mark: "issues" };
  return { word: "Clean", tone: "success", mark: "clean" };
}

/** Whether what a round found still stands: a later commit, or the task being done, makes it history. */
export const isCurrent = (round: ReviewRound, task: Pick<TaskDetail, "status">): boolean =>
  round.newest && task.status !== "done";

/** A hand-off that didn't get through, which nobody has retried since. */
export const handOffFailed = (run: SailRun): boolean => run.status === "failed" && !isRetried(run.dedupeKey);

/** The verdicts of a round that count for the branch the pull request goes into. */
const standingVerdicts = (round: PrRound): ReviewerAttempt[] => round.reviewers.filter((r) => r.output && !r.outdated);

/**
 * How many reviewers the commit gets and how many have started, when some haven't: Sail keeps no run for one that waits
 * for room, so only the others' verdicts say. One whose verdict is on another base branch has yet to start again. Null
 * when none is missing, or exactly these verdicts were handed on without it.
 */
function awaited(round: PrRound): { started: number; expected: number } | null {
  const standing = standingVerdicts(round);
  const key = combinedKey(standing.map((r) => r.output!));
  const handedOn = (run: SailRun) => {
    const of = parseTaskPrRunKey(unretiredKey(run.dedupeKey));
    return run.status === "succeeded" && of?.kind === "handoff" && of.key === key;
  };
  if (standing.length > 0 && round.handoffs.some(handedOn)) return null;
  const newest = (
    standing.length > 0 ? standing : round.reviewers.filter((r) => r.output)
  ).reduce<ReviewerAttempt | null>((a, b) => (a && a.run.createdAt >= b.run.createdAt ? a : b), null);
  const expected = newest?.output?.reviewers ?? 1;
  const started = round.reviewers.filter((r) => !r.outdated).length;
  return expected > started ? { started, expected } : null;
}

function prState(round: PrRound, task: StateTask): RoundState {
  const current = isCurrent(round, task);
  const { reviewers, handoffs } = round;
  const states = reviewers.map((r) => reviewerState(r, current));
  const going = reviewers.filter((r) => isActive(r.run));
  if (going.length > 0) {
    return going.some((r) => r.run.status === "running")
      ? { word: "Reviewing", tone: "info", mark: "going" }
      : { word: "Queued", tone: "info", mark: "waiting" };
  }
  const failed = states.filter((s) => s.mark === "failed").length;
  if (failed > 0) {
    const word = reviewers.length === 1 ? "Review failed" : `${plural(failed, "reviewer")} failed`;
    return { word, tone: current ? "error" : "muted", mark: "failed" };
  }
  if (handoffs[0] && handOffFailed(handoffs[0])) {
    return { word: "Hand-off failed", tone: current ? "error" : "muted", mark: "failed" };
  }
  const verdicts = reviewers.flatMap((r) => (r.output ? [r.output] : []));
  const asks = verdicts.some((o) => (o.needsPerson?.length ?? 0) > 0);
  if (asks && current && signOffAsks(task).some((a) => a.linkId === round.linkId)) {
    return { word: "Waiting for you", tone: "warning", mark: "issues" };
  }
  const stopped = states.find((s, i) => s.mark === "waiting" && !reviewers[i]!.outdated);
  if (stopped) return stopped;
  const standing = standingVerdicts(round).map((r) => r.output!);
  if (standing.some((o) => o.actionable > 0)) {
    const counts = roundCounts(round);
    const worst = standing.some((o) => pointsToFix(o) > 0) && FINDING_SEVERITIES.find((s) => counts[s] > 0);
    const word = worst ? `${counts[worst]} ${worst}` : "Points for you";
    return { word, tone: current ? "warning" : "muted", mark: "issues" };
  }
  const skipped = states.find((s) => s.mark === "skipped");
  if (skipped) return skipped;
  if (reviewers.length === 0) return { word: "Handed on", tone: "muted", mark: "skipped" };
  const missing = awaited(round);
  if (missing) {
    const word = standing.length > 0 ? `${missing.started} of ${missing.expected} reviewed` : "To review again";
    return { word, tone: current ? "info" : "muted", mark: "waiting" };
  }
  return { word: "Clean", tone: "success", mark: "clean" };
}

export function roundState(round: ReviewRound, task: StateTask): RoundState {
  if (round.kind === "pr") return prState(round, task);
  const state = localState(round, task.review);
  // One state, one colour: the flag's, as in Now, when local review has raised one.
  const flag = round.newest ? task.attention.find(isLocalFlag) : undefined;
  return flag ? { ...state, tone: flag.severity } : state;
}

const isLocalFlag = (flag: TaskDetail["attention"][number]) => flag.kind.startsWith("review_");

const runsOf = (round: PrRound): SailRun[] => [
  ...round.reviewers.flatMap((r) => [r.run, ...r.others]),
  ...round.handoffs,
];

/**
 * The round the folded section is about: the one behind the flag its header shows (`reason`), so that the words say what
 * the icon is for, else the newest.
 */
function summaryRound(
  rounds: readonly ReviewRound[],
  reason: TaskDetail["attention"][number] | null,
  flagged: SailRun | null,
): ReviewRound | null {
  const behind = !reason
    ? undefined
    : isLocalFlag(reason)
      ? rounds.find((r) => r.kind === "local")
      : rounds.find((r) => r.kind === "pr" && flagged !== null && runsOf(r).includes(flagged));
  return behind ?? rounds[0] ?? null;
}

/** What the folded section says: which kind of review, and how it stands. Null when there was none. */
export function reviewsSummary(
  rounds: readonly ReviewRound[],
  task: StateTask,
  reason: TaskDetail["attention"][number] | null,
  flagged: SailRun | null,
): { kind: ReviewRound["kind"]; state: RoundState } | null {
  const round = summaryRound(rounds, reason, flagged);
  if (!round) return null;
  const state = roundState(round, task);
  // A finding of an earlier local round that has to be fixed (one reopened, say): the newest round is clean, not the task.
  // The board reviewer's flag is about all of those findings, whatever the newest round says.
  const byFindings = reason ? reason.kind === "review_unattended" : state.mark === "clean";
  if (byFindings && task.review?.state === "changes_requested") {
    return { kind: "local", state: { word: reviewBadgeLabel(task.review), tone: "warning", mark: "issues" } };
  }
  return { kind: round.kind, state };
}

/**
 * Whether an earlier round shows even while they are folded, like a run in the Sail section: one still going, the one
 * behind the task's Sail flag, or the local round behind a flag about local review.
 */
export function roundNeedsYou(
  round: ReviewRound,
  attention: TaskDetail["attention"],
  flagged: SailRun | null,
): boolean {
  if (round.kind === "local") {
    const { status } = round.review;
    return round.newest && (status === "pending" || status === "running" || attention.some(isLocalFlag));
  }
  return runsOf(round).some((run) => run === flagged || isActive(run));
}

// ── What a round says ────────────────────────────────────────────────────

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** "#214", for a task with more than one pull request; null when there is no doubt which one it is. */
export function prName(round: PrRound, rounds: readonly ReviewRound[], links: TaskDetail["links"]): string | null {
  const ids = new Set([
    ...links.flatMap((l) => (l.kind === "pr" ? [l.id] : [])),
    ...rounds.flatMap((r) => (r.kind === "pr" ? [r.linkId] : [])),
  ]);
  if (ids.size < 2) return null;
  const link = links.find((l) => l.id === round.linkId);
  const number =
    (link?.kind === "pr" ? link.ref?.number : undefined) ??
    // The link was removed since; its reviews still say where they are.
    /\/(\d+)\/?$/.exec(round.reviewers.find((r) => r.output)?.output?.prUrl ?? "")?.[1];
  return number === undefined ? null : `#${number}`;
}

/** "Pull request, round 2" or "Local, round 1": which kind it is always comes first, in words. */
export function roundName(round: ReviewRound, pr: string | null): string {
  if (round.kind === "local") return `Local, round ${round.review.round}`;
  const kind = pr ? `Pull request ${pr}` : "Pull request";
  if (round.round === null) return kind;
  return `${kind}, round ${round.round}${round.carried ? ", kept" : ""}`;
}

/** A round the user allowed past the limit isn't "4 of 3". */
const ofLimit = (round: number, maxRounds: number | null): string =>
  maxRounds !== null && round <= maxRounds ? ` of ${maxRounds}` : "";

/** The heading over the newest round: its name with the limit, then the commit, or who reviewed it. */
export function roundTitle(round: ReviewRound, pr: string | null, badge: TaskDetail["review"]): string {
  if (round.kind === "pr") {
    const { round: n, maxRounds, carried } = round;
    const of = n !== null && !carried ? ofLimit(n, maxRounds) : "";
    return `${roundName(round, pr)}${of} · commit ${shortSha(round.headOid)}`;
  }
  const { review } = round;
  const of = !badge
    ? ""
    : badge.round === review.round
      ? ` of ${badge.maxRounds}`
      : `, ${badge.round} of ${badge.maxRounds} this cycle`;
  return [`${roundName(round, pr)}${of}`, review.reviewer, review.skill].filter(Boolean).join(" · ");
}

/** "Kept from 7c2de08 after merging main in, so it used no round". */
export const carriedText = ({ from, baseRef }: NonNullable<PrRound["carried"]>): string =>
  `Kept from ${shortSha(from)} after merging ${baseRef ?? "the base branch"} in, so it used no round`;

/** "1 major, 3 FYI": what a review asks for, then what it only mentions. */
const countsText = (counts: SeverityCounts, fyi: number): string | null =>
  [
    ...FINDING_SEVERITIES.filter((severity) => counts[severity] > 0).map(
      (severity) => `${counts[severity]} ${severity}`,
    ),
    ...(fyi > 0 ? [`${fyi} FYI`] : []),
  ].join(", ") || null;

/** The small line of an earlier round. */
export function roundDetail(round: ReviewRound): string {
  if (round.kind === "local") {
    const { reviewer, findings, status } = round.review;
    const found =
      findings.length > 0 ? plural(findings.length, "finding") : status === "submitted" ? "No findings" : null;
    return [reviewer, found].filter(Boolean).join(" · ");
  }
  if (round.carried) return carriedText(round.carried);
  const going = round.reviewers.filter((r) => isActive(r.run)).length;
  const standing = standingVerdicts(round);
  const fyi = standing.reduce((sum, r) => sum + (r.output?.fyi ?? 0), 0);
  const found = standing.length > 0 ? (countsText(roundCounts(round), fyi) ?? "no issues") : null;
  const missing = awaited(round);
  return [
    missing
      ? `${missing.started} of ${missing.expected} reviewers`
      : round.reviewers.length > 0
        ? plural(round.reviewers.length, "reviewer")
        : null,
    going > 0 ? `${going} still reviewing` : found,
    `commit ${shortSha(round.headOid)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What a reviewer found: "1 point for you, 1 minor, 2 FYI", "No issues", and what was signed off since. */
export function verdictText({ run, output }: ReviewerAttempt): string | null {
  if (!output) return null;
  const waiting = output.needsPerson?.length ?? 0;
  const asked = askedOf(run);
  const settled = (prReviewOutput(run)?.needsPerson?.length ?? 0) - waiting;
  const found = [
    // Without `requests` they are in the counts, and can't be told from the rest.
    asked > 0 && waiting > 0 ? `${plural(waiting, "point")} for you` : null,
    countsText(issueCounts(output, asked), output.fyi),
  ]
    .filter(Boolean)
    .join(", ");
  return [found || (settled > 0 ? null : "No issues"), settled > 0 ? `${settled} signed off` : null]
    .filter(Boolean)
    .join(" · ");
}

/**
 * What a reviewer's row says that its round's heading can't say for all of them: its own round, a verdict it kept, and
 * one on another base branch.
 */
export function reviewerNote(reviewer: ReviewerAttempt, round: PrRound): string | null {
  const from = round.carried ? null : keptFrom(reviewer);
  const same = reviewer.round === round.round && reviewer.maxRounds === round.maxRounds;
  const own =
    reviewer.round === null || same ? null : `round ${reviewer.round}${ofLimit(reviewer.round, reviewer.maxRounds)}`;
  const old = reviewer.outdated && `read against ${reviewer.outdated}, to review again`;
  return [own, from ? `kept from ${shortSha(from)}` : null, old].filter(Boolean).join(", ") || null;
}

/** When the round was last heard of: its last run or review to finish, else when that started. */
export function roundTime(round: ReviewRound): string {
  if (round.kind === "local") return round.review.completedAt ?? round.review.createdAt;
  const times = [...round.reviewers.map((r) => r.run), ...round.handoffs].map(runTime);
  return times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

export const runTime = (run: Pick<SailRun, "finishedAt" | "startedAt" | "createdAt">): string =>
  run.finishedAt ?? run.startedAt ?? run.createdAt;
