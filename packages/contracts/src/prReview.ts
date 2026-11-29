import { z } from "zod";
import type { AutopilotRun } from "./autopilot.ts";
import { BRAND } from "./brand.ts";
import { FINDING_SEVERITIES, FindingSeverity, type SeverityCounts } from "./reviews.ts";

// Autopilot's PR review (docs/features/autopilot.md#review-prs): a read-only agent reviews a linked pull request and
// answers with its findings; the server posts them on GitHub as a comment review. The board keeps only the verdict,
// on the run, and the fix automation reads it from there.

/** The automation's key, stored in settings and runs. */
export const AUTOPILOT_REVIEW_PRS = "review_prs";

/**
 * Whether Review PRs reviews a task's PR where it resolves like this: Your PRs is on, or the task's epic set its own On
 * or Preview, which can only mean its tasks' PRs. Used by the check and by the merge gate, so a PR isn't held for a
 * review that will never come.
 */
export const reviewsTaskPrs = (resolved: { source: string; config: Record<string, unknown> | null }): boolean =>
  resolved.source === "epic" || resolved.config?.ownPrs !== false;

/**
 * What a Review PRs run that stopped for the user leaves on its output (`output[key] === true`), so a retry of it grants
 * one more review round, or one more conflict resolution review. The panel reads them to say so on Retry.
 */
export const REVIEW_ROUNDS_USED_UP = "roundsUsedUp";
export const CONFLICT_REVIEWS_USED_UP = "conflictReviewsUsedUp";

/** The fix automation's key (docs/features/autopilot.md#fix-prs), which acts on the reviews' hand-off. */
export const AUTOPILOT_FIX_PRS = "fix_prs";

/** The start of the dedupe key of every run that records Fix PRs giving up (`fix:gave_up:<link>[:<head>|:conflicts]`). */
export const FIX_GAVE_UP_KEY_PREFIX = "fix:gave_up:";

/** The first line of the review's summary, and so how a reader tells Autopilot's review from the user's own. */
export const prReviewHeader = (): string => `📋 ${BRAND.name} Autopilot review`;

/** The short mark at the start of each inline comment. */
export const prReviewMarker = (): string => `📋 ${BRAND.name} Autopilot`;

/**
 * The mark a session the user started with "Fix in →" puts at the start of its replies. Autopilot posts as the user, and
 * so does that session: without a mark of its own, its replies would read as the user's own requests.
 */
export const prFixSessionMarker = (): string => `📋 ${BRAND.name} · fix session`;

/** The first line of Fix PRs' one PR comment answering review summaries and PR comments, which have no thread. */
export const prCommentReply = (): string => `${prReviewMarker()} · reply`;

/** The first line of Fix PRs' reply on a thread it fixed: the server resolves the thread once `sha` is on the PR. */
export const prFixedReply = (sha: string): string => `${prReviewMarker()} · fixed in ${sha}`;

/** The first line of Fix PRs' reply on a thread whose point it needs clarified; the answer starts another attempt. */
export const prQuestionReply = (): string => `${prReviewMarker()} · question`;

/** The first line of Fix PRs' reply on a thread it won't fix; the thread stays open for the reviewer. */
export const prDeclinedReply = (reason: string): string => `${prReviewMarker()} · declined: ${reason}`;

/**
 * What a comment carrying Autopilot's mark says, from its first line after the mark: fixed (with the commit), declined,
 * or something else (its own review comment, say). A fix session's reply (`prFixSessionMarker`) is always something
 * else: the user watches that session and resolves its threads. Null for a comment without either mark. Lenient about
 * the separator, so replies written before the format was fixed ("📋 … Autopilot" then "Fixed in abc1234" on the next
 * line) count.
 */
export function parseAutopilotReply(
  body: string,
): { kind: "fixed"; sha: string } | { kind: "declined" } | { kind: "other" } | null {
  const text = body.trimStart();
  if (text.startsWith(prFixSessionMarker())) return { kind: "other" };
  const marker = prReviewMarker();
  if (!text.startsWith(marker)) return null;
  const first =
    text
      .slice(marker.length)
      .split(/\r?\n/)
      .map((line) => line.replace(/^[\s·:—-]+/, ""))
      .find((line) => line.trim() !== "") ?? "";
  if (/^declined\b/i.test(first)) return { kind: "declined" };
  const fixed = /^fixed in\s+`?([0-9a-f]{7,40})\b/i.exec(first);
  return fixed ? { kind: "fixed", sha: fixed[1]!.toLowerCase() } : { kind: "other" };
}

/**
 * Whether a comment or review starts with Autopilot's mark or a fix session's: posted by the board's agents, which post
 * as the user, rather than written by the user.
 */
export const isAutopilotMarked = (body: string | null | undefined): boolean => parseAutopilotReply(body ?? "") !== null;

/** The dedupe key of the review of one PR link at one head commit. */
export const prReviewDedupeKey = (linkId: string, headOid: string): string => `review:pr:${linkId}:${headOid}`;

/** Whether a run's dedupe key is a review of this link, at any head commit. */
export const isReviewOfLink = (dedupeKey: string, linkId: string): boolean =>
  dedupeKey.startsWith(`review:pr:${linkId}:`);

/** One point the reviewer raised, as the agent reports it. FYI points are posted but never ask for a fix. */
export const PrReviewIssue = z.object({
  severity: FindingSeverity,
  title: z.string().min(1),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  /** What goes wrong and when. */
  body: z.string().optional(),
  suggestion: z.string().optional(),
  fyi: z.boolean(),
});
export type PrReviewIssue = z.infer<typeof PrReviewIssue>;

/** What the review agent returns as its structured answer. The server posts it; the agent posts nothing. */
export const PrReviewVerdict = z.object({
  summary: z.string(),
  /** Every point in the review, the FYI ones too. */
  issues: z.array(PrReviewIssue),
  /** Ids of earlier Autopilot inline comments whose point is now fixed: the server resolves their threads. */
  fixed: z.array(z.number().int()).optional(),
});
export type PrReviewVerdict = z.infer<typeof PrReviewVerdict>;

/** The same as a JSON schema, for `claude -p --json-schema`. */
export const PR_REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "One paragraph: your overall verdict and the main risks." },
    issues: {
      type: "array",
      description: "Every point in the review, including the FYI ones. Empty when the change is clean.",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: FindingSeverity.options },
          title: { type: "string", description: "One line." },
          file: { type: "string", description: "Repo-relative path." },
          line: {
            type: "integer",
            minimum: 1,
            description: "A line of the file at the reviewed commit, in the PR's diff.",
          },
          body: { type: "string", description: "What goes wrong and when." },
          suggestion: { type: "string", description: "A concrete fix." },
          fyi: { type: "boolean", description: "True for a point that needs no action." },
        },
        required: ["severity", "title", "fyi"],
      },
    },
    fixed: {
      type: "array",
      description:
        "The comment ids of earlier Autopilot review comments whose point is now fixed at this commit. Empty when there are none.",
      items: { type: "integer" },
    },
  },
  required: ["summary", "issues"],
} as const;

/**
 * What the review means for the loop: nothing to fix, hand over to the fix automation, out of rounds, or waiting on
 * the user: its only points at or above the threshold are ones only a person can settle (`needsPerson`).
 */
export const PrReviewHandoff = z.enum(["clean", "fix", "gave_up", "needs_person"]);
export type PrReviewHandoff = z.infer<typeof PrReviewHandoff>;

/** Why a verdict cost no round (see `PrReviewRunOutput.basis`). */
export const PrReviewBasis = z.enum(["carried", "conflict_review"]);
export type PrReviewBasis = z.infer<typeof PrReviewBasis>;

/**
 * What a finished review leaves on its run (`run.output`): the contract with the fix automation. A run with
 * `handoff: "fix"` is a review whose issues the fix automation should address, but only while it is `currentPrReview`
 * (the PR's head hasn't moved since). `reviewId`s tell it which reviews on the PR are Autopilot's own.
 */
export const PrReviewRunOutput = z.object({
  kind: z.literal("pr_review"),
  linkId: z.string(),
  prUrl: z.string(),
  /** The PR's head commit the review was posted against, in full: the same value as the snapshot's `headOid`. */
  headOid: z.string(),
  /** Which review of the PR this was, counting from 1. */
  round: z.number().int().positive(),
  maxRounds: z.number().int().positive(),
  reviewUrl: z.string(),
  reviewId: z.number().int().nullable(),
  /** Non-FYI issues by severity. */
  counts: z.object({
    blocking: z.number().int(),
    major: z.number().int(),
    minor: z.number().int(),
    nit: z.number().int(),
  }),
  /** Issues the reviewer put under FYI. */
  fyi: z.number().int(),
  /** The lowest severity that counted: the engine's fix threshold, raised to at least major on the last round. */
  threshold: FindingSeverity,
  /** Non-FYI issues at or above `threshold`. */
  actionable: z.number().int(),
  handoff: PrReviewHandoff,
  /** The titles of the points only the user can settle ("Needs a person: …"); counted in `actionable`, never fixed. */
  needsPerson: z.array(z.string()).optional(),
  /** Autopilot's own earlier threads this round confirmed fixed and resolved. */
  resolvedThreads: z.number().int().optional(),
  /**
   * Set when this verdict didn't cost a round, because the head only moved by merging the PR's base branch in:
   * `carried` copies the verdict at `carriedFrom` with no agent (git merged it on its own), `conflict_review` is a
   * review of how hand-resolved conflicts were resolved. Unset on a counted round. `round` is then the last counted one.
   */
  basis: PrReviewBasis.optional(),
  /** With `basis`: the reviewed head the verdict was carried from (or whose merge was reviewed). */
  carriedFrom: z.string().optional(),
  /**
   * A conflict review's: the earlier review whose points are still open and counted here, so the fix automation reads
   * them there (this review's own comments are only about the merge).
   */
  openFrom: z.object({ reviewId: z.number().int().nullable(), reviewUrl: z.string() }).optional(),
});
export type PrReviewRunOutput = z.infer<typeof PrReviewRunOutput>;

type ReviewRun = Pick<AutopilotRun, "automation" | "status" | "dryRun" | "output">;

/** The review verdict a run left, or null when the run isn't a finished PR review. */
export function prReviewOutput(run: ReviewRun): PrReviewRunOutput | null {
  if (run.automation !== AUTOPILOT_REVIEW_PRS || run.status !== "succeeded" || run.dryRun) return null;
  const parsed = PrReviewRunOutput.safeParse(run.output);
  return parsed.success ? parsed.data : null;
}

/**
 * The newest finished review of the link, of any head. `runs` are newest first, as `runsForTask` lists them: the
 * highest round wins, and on a tie (a verdict carried forward or a conflict review keeps its round) the newer run.
 */
export function latestPrReview(runs: readonly ReviewRun[], linkId: string): PrReviewRunOutput | null {
  let latest: PrReviewRunOutput | null = null;
  for (const run of runs) {
    const out = prReviewOutput(run);
    if (out && out.linkId === linkId && (!latest || out.round > latest.round)) latest = out;
  }
  return latest;
}

/**
 * The newest finished review of the link, only if it is of the PR's current head: the one the fix automation and the
 * merge gate act on. A review of an older commit says nothing about the code now, and a newer review supersedes an
 * older one. `runs` are newest first (see `latestPrReview`).
 */
export function currentPrReview(
  runs: readonly ReviewRun[],
  linkId: string,
  headOid: string | null | undefined,
): PrReviewRunOutput | null {
  const latest = latestPrReview(runs, linkId);
  return latest && headOid && latest.headOid === headOid ? latest : null;
}

/** Whether a review used one of the PR's rounds: one that cost none says so in `basis`. */
export const isCountedReview = (output: Pick<PrReviewRunOutput, "basis">): boolean => output.basis === undefined;

const RANK: Record<FindingSeverity, number> = { blocking: 0, major: 1, minor: 2, nit: 3 };

/** Whether `severity` is at or above `threshold`. */
export const meetsThreshold = (severity: FindingSeverity, threshold: FindingSeverity): boolean =>
  RANK[severity] <= RANK[threshold];

/**
 * The severity bar for one review round. The last allowed round never asks for more than major issues to be fixed,
 * so a low threshold can't send the loop round again for nits it has no round left to check.
 */
export const effectiveFixThreshold = (threshold: FindingSeverity, round: number, maxRounds: number): FindingSeverity =>
  round >= maxRounds && RANK[threshold] > RANK.major ? "major" : threshold;

/** Non-FYI issues by severity, and how many were FYI. */
export function countReviewIssues(issues: readonly PrReviewIssue[]): { counts: SeverityCounts; fyi: number } {
  const counts: SeverityCounts = { blocking: 0, major: 0, minor: 0, nit: 0 };
  let fyi = 0;
  for (const issue of issues) {
    if (issue.fyi) fyi += 1;
    else counts[issue.severity] += 1;
  }
  return { counts, fyi };
}

/**
 * How a reviewer titles a point only the user can settle: an acceptance criterion that asks for a decision in review.
 * The prompts tell reviewers to use it, and the server reads it to hand the point to the user instead of Fix PRs.
 */
export const NEEDS_PERSON_PREFIX = "Needs a person:";

export const isNeedsPersonTitle = (title: string): boolean =>
  title.trimStart().toLowerCase().startsWith(NEEDS_PERSON_PREFIX.toLowerCase());

/** How many of the counted issues are at or above the threshold. */
export const actionableCount = (counts: SeverityCounts, threshold: FindingSeverity): number =>
  FINDING_SEVERITIES.filter((s) => meetsThreshold(s, threshold)).reduce((sum, s) => sum + counts[s], 0);

/** "1 major, 2 minor": the non-zero counts, most severe first; "no issues" when there are none. */
export function describeCounts(counts: SeverityCounts): string {
  const parts = FINDING_SEVERITIES.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${s}`);
  return parts.length > 0 ? parts.join(", ") : "no issues";
}
