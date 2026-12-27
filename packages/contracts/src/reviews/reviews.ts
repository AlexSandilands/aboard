import { z } from "zod";

// Local review: rounds of review on a task, each with findings the implementing agent fixes or declines.
// The loop runs before the PR is opened; see docs/features/local-review.md.

/** blocking and major findings keep the loop going; minor and nit may stay open. */
export const FindingSeverity = z.enum(["blocking", "major", "minor", "nit"]);
export type FindingSeverity = z.infer<typeof FindingSeverity>;

export const FINDING_SEVERITIES: ReadonlyArray<FindingSeverity> = FindingSeverity.options;

/** Severities that must be resolved before a review counts as clean. */
export const isGatingSeverity = (severity: FindingSeverity): boolean => severity === "blocking" || severity === "major";

export const FindingStatus = z.enum(["open", "fixed", "wont_fix"]);
export type FindingStatus = z.infer<typeof FindingStatus>;

/**
 * A round's lifecycle: opened as pending (waiting for a reviewer), running while the board's own headless
 * reviewer works on it, stalled when no reviewer picked it up and no fallback could run, then submitted
 * (findings recorded) or failed.
 */
export const ReviewRoundStatus = z.enum(["pending", "running", "stalled", "submitted", "failed"]);
export type ReviewRoundStatus = z.infer<typeof ReviewRoundStatus>;

/** What opened the round: a move to Review, an explicit request (start_review / button), or a re-review. */
export const ReviewTrigger = z.enum(["move", "manual"]);
export type ReviewTrigger = z.infer<typeof ReviewTrigger>;

/** A skill an agent follows: `builtin` is the board's own, else a SKILL.md found on disk. */
const skillRef = () =>
  z.discriminatedUnion("source", [
    z.object({ source: z.literal("builtin") }),
    z.object({
      source: z.enum(["global", "project"]),
      name: z.string().min(1),
      /** Absolute path to the SKILL.md. */
      path: z.string().min(1),
    }),
  ]);

/** A skill the reviewer follows. `builtin` is the board's own review skill. */
export const ReviewSkillRef = skillRef();
export type ReviewSkillRef = z.infer<typeof ReviewSkillRef>;

export const BUILTIN_REVIEW_SKILL_NAME = "aboard-review";

/** A skill bulk-planning sessions follow, the same shape as a review skill. `builtin` is the board's own. */
export const PlanSkillRef = skillRef();
export type PlanSkillRef = z.infer<typeof PlanSkillRef>;

export const BUILTIN_PLAN_SKILL_NAME = "aboard-plan";

export const planSkillName = (skill: PlanSkillRef): string =>
  skill.source === "builtin" ? BUILTIN_PLAN_SKILL_NAME : skill.name;

/** Actor the board's own headless reviewer records rounds as. */
export const BOARD_REVIEWER = "board reviewer";

/** Actor of what the board does by itself in the loop, such as opening the next round once gating findings are fixed. */
export const BOARD_ACTOR = "board";

export const reviewSkillName = (skill: ReviewSkillRef): string =>
  skill.source === "builtin" ? BUILTIN_REVIEW_SKILL_NAME : skill.name;

export const ReviewFinding = z.object({
  id: z.string(),
  reviewId: z.string(),
  /** "R<round>.<n>", e.g. "R2.3": how agents refer to a finding. */
  label: z.string(),
  severity: FindingSeverity,
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  title: z.string(),
  body: z.string().nullable(),
  suggestion: z.string().nullable(),
  status: FindingStatus,
  resolutionNote: z.string().nullable(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

export const TaskReview = z.object({
  id: z.string(),
  taskId: z.string(),
  round: z.number().int().positive(),
  /** Each move to Review starts a new cycle; the round limit applies per cycle. */
  cycle: z.number().int().positive(),
  status: ReviewRoundStatus,
  trigger: ReviewTrigger,
  openedBy: z.string(),
  /** Who submitted the findings (an agent label, or the headless runner). */
  reviewer: z.string().nullable(),
  /** Name of the skill the reviewer was asked to follow. */
  skill: z.string().nullable(),
  headSha: z.string().nullable(),
  /**
   * The branch the change was to be compared with, as the round was handed out: the task's target then, null for the
   * repository's default branch. Unset for a round from before the board noted it.
   */
  targetBranch: z.string().nullable().optional(),
  /**
   * The submitted review named this round. One that didn't may be a late review of an earlier round, for another branch:
   * its findings count, but not as a review against `targetBranch`.
   */
  roundNamed: z.boolean().optional(),
  summary: z.string().nullable(),
  /** Why the round failed or stalled. */
  error: z.string().nullable(),
  /** When the board asked the task's T3 thread to run this round, because no reviewer had. */
  nudgedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  findings: z.array(ReviewFinding),
});
export type TaskReview = z.infer<typeof TaskReview>;

/**
 * The card badge, derived from the rounds:
 * - pending / running / stalled / failed: the latest round's own status;
 * - changes_requested: blocking or major findings are open and rounds remain;
 * - stuck: they are still open after the last allowed round;
 * - fixed: the latest round raised blocking or major findings and all are resolved, but unverified;
 * - clean: the latest round raised none and none are open from earlier rounds, or a clean PR review came after
 *   the fixes (`verifiedOnPr`).
 */
export const ReviewState = z.enum([
  "pending",
  "running",
  "stalled",
  "failed",
  "changes_requested",
  "stuck",
  "fixed",
  "clean",
]);
export type ReviewState = z.infer<typeof ReviewState>;

const SeverityCounts = z.object({
  blocking: z.number().int(),
  major: z.number().int(),
  minor: z.number().int(),
  nit: z.number().int(),
});
export type SeverityCounts = z.infer<typeof SeverityCounts>;

export const TaskReviewSummary = z.object({
  state: ReviewState,
  /** Rounds so far in the current cycle. */
  round: z.number().int(),
  maxRounds: z.number().int(),
  /** Open findings across all rounds, by severity. */
  open: SeverityCounts,
  /** The latest round was reviewed by the board's own reviewer, not an agent running the loop. */
  byBoard: z.boolean(),
  /** A clean Sail PR review after the last fix stood in for the re-review that no round was left to run. */
  verifiedOnPr: z.boolean(),
  /** When the latest round was submitted (or failed); absent while it is open, and from servers before it was sent. */
  completedAt: z.string().nullish(),
});
export type TaskReviewSummary = z.infer<typeof TaskReviewSummary>;

export const DEFAULT_REVIEW_MAX_ROUNDS = 3;

/** Minimal shapes so the derivation works on DB records and contract objects alike. */
interface RoundLike {
  round: number;
  cycle: number;
  status: ReviewRoundStatus;
  reviewer: string | null;
  completedAt?: string | null;
}
interface FindingLike {
  /** The round that raised it. */
  round: number;
  severity: FindingSeverity;
  status: FindingStatus;
  resolvedAt?: string | null;
}

/** A round replaced before anyone submitted it, as the task got another target branch, uses up none of the limit. */
const countsAsRound = (round: RoundLike, latest: RoundLike): boolean =>
  round.status === "submitted" || round.round === latest.round;

/**
 * `cleanPrReviewAt` is when Sail's newest clean PR review started (`cleanPrReviewTimes` in the runs repo). Fixes the
 * latest round raised are re-reviewed by it when it came after the last of them was resolved: that's what a
 * "fixed" round waits for, and at the round limit no round is left to give it. Matched on time, not on commits,
 * so no git calls are needed.
 */
export function deriveReviewSummary(
  rounds: ReadonlyArray<RoundLike>,
  findings: ReadonlyArray<FindingLike>,
  maxRounds: number,
  cleanPrReviewAt: string | null = null,
): TaskReviewSummary | null {
  const latest = rounds.reduce<RoundLike | null>((acc, r) => (acc && acc.round > r.round ? acc : r), null);
  if (!latest) return null;
  const open: SeverityCounts = { blocking: 0, major: 0, minor: 0, nit: 0 };
  for (const f of findings) if (f.status === "open") open[f.severity] += 1;
  const cycleRounds = rounds.filter((r) => r.cycle === latest.cycle && countsAsRound(r, latest)).length;
  const base = {
    round: cycleRounds,
    maxRounds,
    open,
    byBoard: latest.reviewer === BOARD_REVIEWER,
    verifiedOnPr: false,
    ...(latest.completedAt ? { completedAt: latest.completedAt } : {}),
  };
  if (latest.status !== "submitted") return { ...base, state: latest.status };
  if (open.blocking + open.major > 0) {
    return { ...base, state: cycleRounds >= maxRounds ? "stuck" : "changes_requested" };
  }
  const gating = findings.filter((f) => f.round === latest.round && isGatingSeverity(f.severity));
  if (gating.length === 0) return { ...base, state: "clean" };
  if (cleanPrReviewAt !== null) {
    const reviewedAt = Date.parse(cleanPrReviewAt);
    const resolvedTimes = gating.map((f) => (f.resolvedAt ? Date.parse(f.resolvedAt) : Number.NaN));
    // Without a time for every fix we can't tell the PR review saw them.
    if (resolvedTimes.every((t) => !Number.isNaN(t)) && reviewedAt > Math.max(...resolvedTimes)) {
      return { ...base, state: "clean", verifiedOnPr: true };
    }
  }
  return { ...base, state: "fixed" };
}

/** Whether the implementing agent should run another round. */
export const reviewWantsAnotherRound = (summary: TaskReviewSummary | null): boolean =>
  summary !== null &&
  (summary.state === "changes_requested" || summary.state === "fixed") &&
  summary.round < summary.maxRounds;

/**
 * Whether the loop has ended: the latest round is in and either nothing gating is open, or no further round
 * is allowed (the limit was reached, with findings still open or fixed but unverified).
 */
export const reviewIsDone = (summary: TaskReviewSummary | null): boolean =>
  summary !== null &&
  (summary.state === "clean" || summary.state === "stuck" || summary.state === "fixed") &&
  !reviewWantsAnotherRound(summary);

/**
 * Whether the local loop is still going and its round is yet to come in or its fixes are yet to be reviewed:
 * a round pending, running or stalled, or (with auto-review on, when the board opens the next round) blocking or
 * major findings open with rounds left. A failed round isn't waited on (nothing will run it), and neither is a
 * loop that has ended, stuck included, or fixes nobody will re-review because auto-review is off.
 */
export const reviewIsInProgress = (summary: TaskReviewSummary | null, autoReview: boolean): boolean =>
  summary !== null &&
  (summary.state === "pending" ||
    summary.state === "running" ||
    summary.state === "stalled" ||
    (autoReview && reviewWantsAnotherRound(summary)));

/**
 * Whether a task's PR has to wait for the local loop: with auto-review on, until the task is in Review (the move opens
 * round 1) and the loop has ended. Shared by Review PRs and the `link` note, so they can't drift apart. Review PRs
 * also waits for the task's agent to finish (`prAgentWait` in runThreads.ts, which reads this first).
 */
export const prWaitsForLocalReview = (status: string, review: TaskReviewSummary | null, autoReview: boolean): boolean =>
  autoReview && (status !== "review" || reviewIsInProgress(review, autoReview));

/** Said when a PR is linked before the loop ended: Sail's PR review holds off until the task is in Review and the loop is done. */
export const EARLY_PR_NEXT =
  "Finish the loop first (move_task to review if you haven't, then run the rounds it describes) and push the fixes to this PR; Sail's PR review waits for the loop to end.";

/** A task that goes through the loop again (after PR feedback) already has its PR. */
export const REVIEW_PR_LINKED =
  "If a pull request is already linked, push your changes to it instead of opening another.";

/**
 * What the agent is told wherever the loop has ended with nothing left to fix: the PR comes next, always, or
 * work finished on the board never reaches review on GitHub.
 */
export const REVIEW_DONE_NEXT =
  "The review loop is done: open the pull request now, listing any findings still open in its description, " +
  `unless the user asked you not to; then link it and carry on. ${REVIEW_PR_LINKED}`;

/** The same for the round limit with blocking or major findings still open: fix what can be fixed first. */
export const REVIEW_LIMIT_NEXT =
  "That was the last allowed round, so don't start another: fix or wont_fix what's still open, then open the " +
  `pull request, listing any findings still open in its description, unless the user asked you not to, and link it. ${REVIEW_PR_LINKED}`;

/** Step 4 of the loop and fix prompts, where the loop may still have rounds to run. */
export const REVIEW_PR_STEP =
  "Don't open the pull request while the loop is running: Sail's PR review waits for it, and a PR opened early gets reviewed on GitHub twice. " +
  "When the loop ends (a clean round, or the round limit), always open the pull request, listing any findings " +
  `still open in its description, unless the user asked you not to; then link it and carry on. ${REVIEW_PR_LINKED}`;

/** Fixes nobody will re-review: the loop is out of rounds, and no clean PR review has checked them either. */
export const reviewFixedAtLimit = (summary: TaskReviewSummary): boolean =>
  summary.state === "fixed" && summary.round >= summary.maxRounds;

/** Short badge text for cards. */
export function reviewBadgeLabel(summary: TaskReviewSummary): string {
  const gating = summary.open.blocking + summary.open.major;
  switch (summary.state) {
    case "pending":
      return "Reviewing";
    case "running":
      return "Reviewing";
    case "stalled":
      return "Needs review";
    case "failed":
      return "Review failed";
    case "changes_requested":
      return `${gating} open`;
    case "stuck":
      return `Stuck: ${gating} open`;
    case "fixed":
      return reviewFixedAtLimit(summary) ? "Fixed at round limit" : "Fixed, re-review";
    case "clean":
      return "Reviewed";
  }
}

// ── Inputs ───────────────────────────────────────────────────────────────

export const ReviewFindingInput = z.object({
  severity: FindingSeverity,
  title: z.string().trim().min(1),
  file: z.string().trim().min(1).optional(),
  line: z.number().int().positive().optional(),
  body: z.string().optional(),
  suggestion: z.string().optional(),
});
export type ReviewFindingInput = z.infer<typeof ReviewFindingInput>;

export const SubmitReviewInput = z.object({
  /** Defaults to the latest pending or running round, or a new one; then it allows no merge into a named target. */
  round: z.number().int().positive().optional(),
  summary: z.string().optional(),
  headSha: z.string().trim().min(1).optional(),
  findings: z.array(ReviewFindingInput),
});
export type SubmitReviewInput = z.infer<typeof SubmitReviewInput>;

export const ResolveFindingInput = z.object({
  status: FindingStatus,
  note: z.string().optional(),
});
export type ResolveFindingInput = z.infer<typeof ResolveFindingInput>;

/** A SKILL.md found on disk, offered as a review skill. */
export const SkillInfo = z.object({
  source: z.enum(["global", "project"]),
  name: z.string(),
  description: z.string().nullable(),
  /** Absolute path to the SKILL.md. */
  path: z.string(),
  /** The folder it was found in, e.g. "~/.claude/skills" or ".github/skills", for display. */
  root: z.string(),
});
export type SkillInfo = z.infer<typeof SkillInfo>;
