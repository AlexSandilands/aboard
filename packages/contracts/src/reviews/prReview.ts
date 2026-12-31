import { z } from "zod";
import type { SailRun } from "../sail/sail.ts";
import { isRetried, unretiredKey } from "../sail/runKeys.ts";
import { BRAND } from "../brand.ts";
import { legacyPrReviewMarker } from "../legacyNames.ts";
import { ModelChoice, modelChoiceKey, sameModelChoice } from "../providers/modelProfiles.ts";
import { PROVIDERS, type ProviderId } from "../providers/providers.ts";
import { FINDING_SEVERITIES, FindingSeverity, type SeverityCounts } from "./reviews.ts";
import { notSignedOff, pointsToFix, withSignOffs } from "./signOff.ts";

// Sail's PR review (docs/guide/sail.md#review-prs): a read-only agent reviews a linked pull request and
// answers with its findings; the server posts them on GitHub as a comment review. The board keeps only the verdict,
// on the run, and the fix automation reads it from there.

/** The automation's key, stored in settings and runs. */
export const SAIL_REVIEW_PRS = "review_prs";

/**
 * Whether Review PRs reviews a task's PR where it resolves like this: Your PRs is on, or the task's epic set its own On
 * or Preview, which can only mean its tasks' PRs. Used by the check and by the merge gate, so a PR isn't held for a
 * review that will never come.
 */
export const reviewsTaskPrs = (resolved: { source: string; config: Record<string, unknown> | null }): boolean =>
  resolved.source === "epic" || resolved.config?.ownPrs !== false;

/**
 * What a Review PRs run that stopped for the user leaves on its output (`output[key] === true`), so a retry of it grants
 * one more review round. The panel reads it to say so on Retry.
 */
export const REVIEW_ROUNDS_USED_UP = "roundsUsedUp";

/** The fix automation's key (docs/guide/sail.md#fix-prs), which acts on the reviews' hand-off. */
export const SAIL_FIX_PRS = "fix_prs";

/** The start of the dedupe key of every run that records Fix PRs giving up (`fix:gave_up:<link>[:<head>|:conflicts]`). */
export const FIX_GAVE_UP_KEY_PREFIX = "fix:gave_up:";

/** The first line of the review's summary, and so how a reader tells Sail's review from the user's own. */
export const prReviewHeader = (): string => `📋 ${BRAND.name} Sail review`;

/** The short mark at the start of each inline comment. */
export const prReviewMarker = (): string => `📋 ${BRAND.name} Sail`;

/**
 * The mark a session the user started with "Fix in →" puts at the start of its replies. Sail posts as the user, and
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

/** The mark `text` starts with: Sail's, or the one it had before the rename, on posts from then. */
const markOf = (text: string): string | undefined =>
  [prReviewMarker(), legacyPrReviewMarker()].find((mark) => text.startsWith(mark));

/** Whether a post starts with Sail's mark, the old one included. Unlike `isSailMarked`, not a fix session's. */
export const startsWithSailMark = (body: string): boolean => markOf(body.trimStart()) !== undefined;

/**
 * What a comment carrying Sail's mark says, from its first line after the mark: fixed (with the commit), declined,
 * or something else (its own review comment, say). A fix session's reply (`prFixSessionMarker`) is always something
 * else: the user watches that session and resolves its threads. Null for a comment without either mark. Lenient about
 * the separator, so replies written before the format was fixed ("📋 … Sail" then "Fixed in abc1234" on the next
 * line) count.
 */
export function parseSailReply(
  body: string,
): { kind: "fixed"; sha: string } | { kind: "declined" } | { kind: "other" } | null {
  const text = body.trimStart();
  if (text.startsWith(prFixSessionMarker())) return { kind: "other" };
  const marker = markOf(text);
  if (marker === undefined) return null;
  const first =
    text
      .slice(marker.length)
      .split(/\r?\n/)
      .map((line) => line.replace(/^[\s\u00b7:\u2014-]+/, ""))
      .find((line) => line.trim() !== "") ?? "";
  if (/^declined\b/i.test(first)) return { kind: "declined" };
  const fixed = /^fixed in\s+`?([0-9a-f]{7,40})\b/i.exec(first);
  return fixed ? { kind: "fixed", sha: fixed[1]!.toLowerCase() } : { kind: "other" };
}

/**
 * Whether a comment or review starts with Sail's mark or a fix session's: posted by the board's agents, which post
 * as the user, rather than written by the user.
 */
export const isSailMarked = (body: string | null | undefined): boolean => parseSailReply(body ?? "") !== null;

// ── Reviewers ────────────────────────────────────────────────────────────
// Review PRs can run several independent reviewers ("slots") on each PR head, each on its own model, posting its own
// review and keeping its own round count. Their verdicts are combined into one per head (prReviewsAtHead), which Fix
// PRs and the merge gate act on.

/** The slot every review made before reviewers existed belongs to, and the one an empty reviewers list runs. */
export const DEFAULT_REVIEWER_SLOT = "default";

/** The most reviewers a PR can have at once. */
export const MAX_PR_REVIEWERS = 5;

/** A slot's id goes into dedupe keys (`…:<head>@<slot>`), so it has no `:` or `@`. */
export const ReviewerSlotId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,23}$/, "A reviewer id is up to 24 lower-case letters, digits and dashes");

/**
 * One reviewer of Review PRs: its model, and how many rounds it gets (`rounds`, null for the automation's own). A slot
 * with `rounds: 1` reviews each PR once, then stays out of the loop.
 */
export const PrReviewerSlot = z.object({
  id: ReviewerSlotId,
  model: ModelChoice,
  rounds: z.number().int().min(1).max(10).nullable(),
});
export type PrReviewerSlot = z.infer<typeof PrReviewerSlot>;

/**
 * A task's own say in how many reviewers its PRs get: the first `count` of the automation's reviewers, or exactly
 * these models (with the automation's rounds). Null on the task follows the automation.
 */
export const TaskPrReviewers = z.union([
  z.object({ count: z.number().int().min(1).max(MAX_PR_REVIEWERS) }),
  z.object({ models: z.array(ModelChoice).min(1).max(MAX_PR_REVIEWERS) }),
]);
export type TaskPrReviewers = z.infer<typeof TaskPrReviewers>;

/** A slot as a PR's reviews run it: its rounds resolved. */
export interface ResolvedReviewer {
  id: string;
  model: ModelChoice;
  /** The rounds this reviewer gets per PR, before any the user grants by retrying. */
  rounds: number;
}

/** What `resolvePrReviewers` reads of Review PRs' config. Anything missing or invalid takes the default. */
export interface ReviewersConfig {
  reviewers?: unknown;
  reviewerCount?: unknown;
  modelChoice?: unknown;
  rounds?: unknown;
}

const DEFAULT_ROUNDS = 3;

/**
 * The reviewers configured at a scope, in order. An empty list is one reviewer on the automation's Model, so a board
 * set up before reviewers existed runs as it did. Ids are deduplicated (a hand-edited config), keeping the first.
 */
const baseRounds = (config: ReviewersConfig): number => {
  const rounds = z.number().int().min(1).max(10).safeParse(config.rounds);
  return rounds.success ? rounds.data : DEFAULT_ROUNDS;
};

export function configuredReviewers(config: ReviewersConfig): ResolvedReviewer[] {
  const base = baseRounds(config);
  const listed = z.array(z.unknown()).safeParse(config.reviewers);
  const seen = new Set<string>();
  const out: ResolvedReviewer[] = [];
  for (const raw of listed.success ? listed.data : []) {
    const slot = PrReviewerSlot.safeParse(raw);
    if (!slot.success || seen.has(slot.data.id)) continue;
    seen.add(slot.data.id);
    out.push({ id: slot.data.id, model: slot.data.model, rounds: slot.data.rounds ?? base });
  }
  if (out.length > 0) return out.slice(0, MAX_PR_REVIEWERS);
  const model = ModelChoice.safeParse(config.modelChoice);
  return [{ id: DEFAULT_REVIEWER_SLOT, model: model.success ? model.data : "inherit", rounds: base }];
}

/**
 * A task's own model as a reviewer id: `t` and a hash of the model, so it keeps its id (and with it its rounds and
 * earlier reviews on the PR) wherever it sits in the list, and a removed model's id never passes to the next one. The
 * same model picked again gets `-2`, `-3`….
 */
function pickedReviewerId(model: ModelChoice, taken: ReadonlySet<string>): string {
  let hash = 0x811c9dc5;
  for (const ch of modelChoiceKey(model)) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  const base = `t${hash.toString(36)}`;
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

/**
 * The reviewers a task's PRs get: the first `reviewerCount` configured ones, or what the task asks for. A task's
 * `count` can't go past the reviewers configured. Its `models` all take the automation's rounds, and reuse a
 * configured reviewer's id where one has the same model (so its earlier reviews still count); the rest get an id from
 * their model (`pickedReviewerId`).
 */
export function resolvePrReviewers(
  task: { prReviewers?: TaskPrReviewers | null } | null,
  config: ReviewersConfig,
): ResolvedReviewer[] {
  const all = configuredReviewers(config);
  const own = task?.prReviewers ?? null;
  if (own && "models" in own) {
    const rounds = baseRounds(config);
    const free = [...all];
    const taken = new Set(all.map((s) => s.id));
    return own.models.slice(0, MAX_PR_REVIEWERS).map((model) => {
      const match = free.findIndex((slot) => sameModelChoice(slot.model, model));
      const id = match >= 0 ? free.splice(match, 1)[0]!.id : pickedReviewerId(model, taken);
      taken.add(id);
      return { id, model, rounds };
    });
  }
  const count = own
    ? own.count
    : (() => {
        const parsed = z.number().int().min(1).safeParse(config.reviewerCount);
        return parsed.success ? parsed.data : 1;
      })();
  return all.slice(0, Math.max(1, count));
}

/** Who wrote a review: its slot, and the provider and model it ran on (null when the run didn't say). */
export const PrReviewer = z.object({
  slotId: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
});
export type PrReviewer = z.infer<typeof PrReviewer>;

/** "Claude Code · claude-opus-5-5" ("· opus" when the run didn't say which one that was), "Codex", or null when the run didn't record its provider. */
export function reviewerLabel(reviewer: Pick<PrReviewer, "provider" | "model"> | null | undefined): string | null {
  if (!reviewer?.provider) return null;
  const provider = reviewer.provider as ProviderId;
  const name = provider in PROVIDERS ? PROVIDERS[provider].label : reviewer.provider;
  return reviewer.model ? `${name} · ${reviewer.model}` : name;
}

/** The dedupe key of one reviewer's review of one PR link at one head commit. The default reviewer has no suffix. */
export const prReviewDedupeKey = (linkId: string, headOid: string, slotId: string = DEFAULT_REVIEWER_SLOT): string =>
  `review:pr:${linkId}:${headOid}${slotId === DEFAULT_REVIEWER_SLOT ? "" : `@${slotId}`}`;

/** Whether a run's dedupe key is a review of this link, at any head commit, by any reviewer. */
export const isReviewOfLink = (dedupeKey: string, linkId: string): boolean =>
  dedupeKey.startsWith(`review:pr:${linkId}:`);

/** The start of the dedupe key of every run that hands a PR's finished reviews over. */
export const REVIEW_HANDOFF_KEY_PREFIX = "review:handoff:";

/** The start of the dedupe key of every run recording that reading other people's PRs failed. */
export const REVIEW_POLL_FAILED_KEY_PREFIX = "review:repo-poll-failed:";

/** The dedupe key of the hand-off of what the reviews of a PR link add up to (`key`, the combined verdict's) at a head. */
export const reviewHandoffKey = (linkId: string, headOid: string, key: string): string =>
  `${REVIEW_HANDOFF_KEY_PREFIX}${linkId}:${headOid}:${key}`;

/** What a Review PRs run on a task's PR was about, as its dedupe key says. */
export type TaskPrRunKey =
  | { kind: "review"; linkId: string; headOid: string; slotId: string }
  | { kind: "handoff"; linkId: string; headOid: string; key: string };

/**
 * Reads the dedupe key of a review (`review:pr:<link>:<head>[@<slot>][:<try>]`) or a hand-off
 * (`review:handoff:<link>:<head>:<key>`) of a task's PR; null for any other key. A link id has no colon.
 */
export function parseTaskPrRunKey(dedupeKey: string): TaskPrRunKey | null {
  const [review, kind, linkId, at, ...rest] = dedupeKey.split(":");
  if (review !== "review" || !linkId || !at) return null;
  if (kind === "handoff") return { kind, linkId, headOid: at, key: rest.join(":") };
  if (kind !== "pr") return null;
  const [headOid, slotId] = at.split("@");
  return headOid ? { kind: "review", linkId, headOid, slotId: slotId || DEFAULT_REVIEWER_SLOT } : null;
}

/** The head commit and reviewer of a review run on the link, or null for another link's or not one. */
export function parseReviewKey(dedupeKey: string, linkId: string): { headOid: string; slotId: string } | null {
  const key = parseTaskPrRunKey(dedupeKey);
  return key?.kind === "review" && key.linkId === linkId ? { headOid: key.headOid, slotId: key.slotId } : null;
}

/** Whether the run is one reviewer's review of the link at any head. */
export const isReviewBySlot = (dedupeKey: string, linkId: string, slotId: string): boolean =>
  parseReviewKey(dedupeKey, linkId)?.slotId === slotId;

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
  /** Ids of earlier Sail inline comments whose point is now fixed: the server resolves their threads. */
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
        "The comment ids of earlier Sail review comments whose point is now fixed at this commit. Empty when there are none.",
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
export const PrReviewBasis = z.enum(["carried"]);
export type PrReviewBasis = z.infer<typeof PrReviewBasis>;

/**
 * What a finished review leaves on its run (`run.output`): the contract with the fix automation. A run with
 * `handoff: "fix"` is a review whose issues the fix automation should address, but only while it is `currentPrReview`
 * (the PR's head hasn't moved since). `reviewId`s tell it which reviews on the PR are Sail's own.
 */
export const PrReviewRunOutput = z.object({
  kind: z.literal("pr_review"),
  linkId: z.string(),
  prUrl: z.string(),
  /** The PR's head commit the review was posted against, in full: the same value as the snapshot's `headOid`. */
  headOid: z.string(),
  /**
   * The branch the PR went into when it was reviewed. A PR moved to another base shows another diff at the same head, so
   * the verdict no longer holds (`reviewHoldsFor`). Left out by reviews from before it was kept.
   */
  baseRef: z.string().optional(),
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
  /**
   * The titles of the points only the user can settle ("Needs a person: …"), one for each point; counted in `actionable`,
   * never fixed. As the reviewer gave them: `withSignOffs` takes out what the user signed off since.
   */
  needsPerson: z.array(z.string()).optional(),
  /** How many of `actionable` those are. Left out by reviews from before a request always counted as blocking. */
  requests: z.number().int().nonnegative().optional(),
  /** Sail's own earlier threads this round confirmed fixed and resolved. */
  resolvedThreads: z.number().int().optional(),
  /**
   * Set when this verdict didn't cost a round: `carried` copies the verdict at `carriedFrom` with no agent, because the
   * head only merged the PR's base branch in, with no conflicts, and every gate the project has passed on the merged
   * branch. Unset on a counted round. `round` is then the last counted one.
   */
  basis: PrReviewBasis.optional(),
  /** With `basis`: the reviewed head the verdict was carried from. */
  carriedFrom: z.string().optional(),
  /** Which reviewer wrote it, and on what. Left out by reviews made before reviewers existed: those are the default's. */
  reviewer: PrReviewer.optional(),
  /**
   * How many reviewers the PR had at this head, when more than one: their hand-off run then says what the reviews add
   * up to (`ReviewHandoffOutput`), and readers count a gave-up there, not on each review.
   */
  reviewers: z.number().int().min(2).optional(),
});
export type PrReviewRunOutput = z.infer<typeof PrReviewRunOutput>;

/** What Review PRs' hand-off run leaves once no reviewer is still to finish at a head: the combined verdict. */
export const ReviewHandoffOutput = z.object({
  kind: z.literal("review_handoff"),
  linkId: z.string(),
  headOid: z.string(),
  handoff: PrReviewHandoff,
  reviewers: z.number().int().positive(),
  /** How many of `reviewers` finished; the rest failed or stopped. Left out by runs from before it was kept. */
  finished: z.number().int().nonnegative().optional(),
  /**
   * What the hand-off took Fix PRs to do with the points when it told the task's thread: nudge that thread itself
   * (`thread`), or fix them in a run of its own (`own`), which Fix PRs then keeps to. Left out when nothing was decided.
   */
  fixPrs: z.enum(["thread", "own"]).optional(),
});
export type ReviewHandoffOutput = z.infer<typeof ReviewHandoffOutput>;

/**
 * Whether a Review PRs run records Sail giving up on a PR: a lone reviewer's review that did, or the hand-off of
 * several whose combined verdict did. One of several reviewers using its last round isn't giving up.
 */
export function reviewRunGaveUp(run: ReviewRun): boolean {
  if (run.automation !== SAIL_REVIEW_PRS || run.status !== "succeeded" || run.dryRun) return false;
  const review = prReviewOutput(run);
  if (review) return review.handoff === "gave_up" && review.reviewers === undefined;
  const handoff = ReviewHandoffOutput.safeParse(run.output);
  return handoff.success && handoff.data.handoff === "gave_up" && handoff.data.reviewers > 1;
}

/** The reviewer slot a review belongs to: a review made before reviewers existed is the default one's. */
export const reviewSlotOf = (output: Pick<PrReviewRunOutput, "reviewer">): string =>
  output.reviewer?.slotId ?? DEFAULT_REVIEWER_SLOT;

type ReviewRun = Pick<SailRun, "automation" | "status" | "dryRun" | "output">;

/** The review verdict a run left, or null when the run isn't a finished PR review. */
export function prReviewOutput(run: ReviewRun): PrReviewRunOutput | null {
  if (run.automation !== SAIL_REVIEW_PRS || run.status !== "succeeded" || run.dryRun) return null;
  const parsed = PrReviewRunOutput.safeParse(run.output);
  return parsed.success ? parsed.data : null;
}

/**
 * The newest finished review of the link, of any head, by one reviewer (`slotId`) or, left out, by any. `runs` are
 * newest first, as `runsForTask` lists them: the highest round wins, and on a tie (a verdict carried forward keeps its
 * round) the newer run.
 */
export function latestPrReview(runs: readonly ReviewRun[], linkId: string, slotId?: string): PrReviewRunOutput | null {
  let latest: PrReviewRunOutput | null = null;
  for (const run of runs) {
    const out = prReviewOutput(run);
    if (!out || out.linkId !== linkId || (slotId !== undefined && reviewSlotOf(out) !== slotId)) continue;
    if (!latest || out.round > latest.round) latest = out;
  }
  return latest;
}

/**
 * One reviewer's newest finished review of the link, only if it is of the PR's current head. A review of an older
 * commit says nothing about the code now, and a newer review supersedes an older one. `runs` are newest first (see
 * `latestPrReview`). The default reviewer's unless `slotId` says otherwise: with several reviewers, read
 * `prReviewsAtHead`, which Fix PRs and the merge gate act on.
 */
export function currentPrReview(
  runs: readonly ReviewRun[],
  linkId: string,
  headOid: string | null | undefined,
  slotId: string = DEFAULT_REVIEWER_SLOT,
): PrReviewRunOutput | null {
  const latest = latestPrReview(runs, linkId, slotId);
  return latest && headOid && latest.headOid === headOid ? latest : null;
}

/** The branch a PR goes into now, for judging whether a review of it still holds. */
export interface ReviewedBase {
  ref: string | null | undefined;
  /**
   * A review that doesn't say what it was read against doesn't hold. Set for a task with a target branch of its own or
   * its project's: such a review is from before there were any, when the PR went somewhere else.
   */
  mustSay: boolean;
}

/** Whether a review was read against the branch the PR goes into now. */
export function reviewHoldsFor(output: Pick<PrReviewRunOutput, "baseRef">, base: ReviewedBase | undefined): boolean {
  if (!base) return true;
  if (output.baseRef === undefined) return !base.mustSay;
  return output.baseRef === base.ref;
}

type KeyedReviewRun = ReviewRun & Pick<SailRun, "dedupeKey">;

/** The basis a run's output names, whatever else it holds. */
const reviewBasisOf = (output: Record<string, unknown> | null | undefined): PrReviewBasis | undefined =>
  output?.basis === "carried" ? output.basis : undefined;

/** Whether a run's key is of this reviewer's review of the link at `headOid` (any try). */
const atHeadKey = (dedupeKey: string, linkId: string, slotId: string, headOid: string): boolean => {
  const key = parseReviewKey(dedupeKey, linkId);
  return key !== null && key.slotId === slotId && key.headOid === headOid;
};

/** How far one reviewer is through its rounds on a link, as the check and the combined verdict count them. */
export interface ReviewerRounds {
  /** Counted rounds it has used: reviews that posted (not skipped), less carried verdicts. */
  used: number;
  /** Its rounds plus any the user granted by retrying a "rounds used up" run at `headOid`. */
  maxRounds: number;
}

/**
 * One reviewer's rounds on the link. A retried notice grants one more round at its own head only:
 * a notice of an older head said nothing about this one, so retrying it late banks nothing for later.
 */
export function reviewerRounds(
  runs: readonly KeyedReviewRun[],
  linkId: string,
  slot: Pick<ResolvedReviewer, "id" | "rounds">,
  headOid: string,
): ReviewerRounds {
  let used = 0;
  let granted = 0;
  for (const run of runs) {
    if (run.automation !== SAIL_REVIEW_PRS || run.dryRun) continue;
    if (isRetried(run.dedupeKey)) {
      if (!atHeadKey(unretiredKey(run.dedupeKey), linkId, slot.id, headOid)) continue;
      if (run.output?.[REVIEW_ROUNDS_USED_UP] === true) granted += 1;
      continue;
    }
    if (parseReviewKey(run.dedupeKey, linkId)?.slotId !== slot.id || run.status === "skipped") continue;
    if (reviewBasisOf(run.output) === undefined) used += 1;
  }
  return { used, maxRounds: slot.rounds + granted };
}

/**
 * Where one reviewer is at the PR's head: `done` with its verdict, `pending` (still to run, running, or tried again
 * after a failure in passing), or `stopped`: its run at this head failed, or stopped for the user (its rounds used
 * up). A stopped reviewer keeps the merge gate shut until its run is retried.
 */
export interface ReviewerAtHead {
  slot: ResolvedReviewer;
  state: "done" | "pending" | "stopped";
  review: PrReviewRunOutput | null;
  rounds: ReviewerRounds;
  /** Why it is `stopped`; null in any other state. */
  stop: ReviewerStop | null;
}

/** How a stopped reviewer's newest run at the head ended. */
export interface ReviewerStop {
  /** Its run failed; otherwise it stopped for the user (its rounds used up). */
  failed: boolean;
  /** What it ran on or, when it stopped before running anything, what it last reviewed on; null when neither is known. */
  reviewer: Pick<PrReviewer, "provider" | "model"> | null;
  /** The run's own words, on one short line without its full stop; null when it left none. */
  reason: string | null;
}

const STOP_REASON_CHARS = 160;

/** The first line of a run's error or summary, cut to fit in a sentence. */
function stopReason(text: string | null): string | null {
  const line = (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return null;
  if (line.length <= STOP_REASON_CHARS) return line.replace(/\.$/, "");
  // Between words, unless the line is one long one.
  const cut = line.lastIndexOf(" ", STOP_REASON_CHARS);
  return `${line.slice(0, cut > 0 ? cut : STOP_REASON_CHARS)}…`;
}

/** The reviewers' verdicts at one head, read as one. */
export interface CombinedPrReview {
  /**
   * `fix` when some review has points to fix and some reviewer will review again; `gave_up` when none will; else
   * `needs_person` when only points for the user are left, or `clean`.
   */
  handoff: PrReviewHandoff;
  /** Every review's points at or above its threshold, "Needs a person" ones not signed off included. */
  actionable: number;
  /** The "Needs a person" titles of every review that the user hasn't signed off, each once. */
  needsPerson: string[];
  /** The finished reviews, in the reviewers' order, without what the user signed off (`withSignOffs`). */
  reviews: PrReviewRunOutput[];
  /** Those with points for Fix PRs (actionable beyond the "Needs a person" ones). */
  toFix: PrReviewRunOutput[];
  /** What Fix PRs' trigger is keyed on: every finished review's id (or round), sorted. One review keys as before. */
  key: string;
}

export interface PrReviewsAtHead {
  /** The reviewers this head waits for, in order. */
  reviewers: ReviewerAtHead[];
  pending: ReviewerAtHead[];
  stopped: ReviewerAtHead[];
  /** Null while a reviewer is pending, or when none has finished. */
  combined: CombinedPrReview | null;
}

/** "review@123" for one review, "review@123,456" for several: the key Fix PRs' review trigger and the hand-off dedupe on. */
export const combinedKey = (reviews: ReadonlyArray<Pick<PrReviewRunOutput, "reviewId" | "round">>): string =>
  `review@${reviews
    .map((r) => (r.reviewId !== null ? String(r.reviewId) : `r${r.round}`))
    .sort((a, b) => a.localeCompare(b))
    .join(",")}`;

/** One reviewer's verdict on the PR at `headOid`, read against the branch it goes into now. `runs` are newest first. */
const verdictAt = (
  runs: readonly KeyedReviewRun[],
  linkId: string,
  slotId: string,
  headOid: string,
  base: ReviewedBase | undefined,
): PrReviewRunOutput | undefined =>
  runs
    .filter((r) => atHeadKey(r.dedupeKey, linkId, slotId, headOid))
    .map((r) => prReviewOutput(r))
    .find((o): o is PrReviewRunOutput => o?.headOid === headOid && reviewHoldsFor(o, base));

/**
 * The reviewers' verdicts on a PR at its head, and what they add up to: what Fix PRs, the merge gate and Merge into
 * epic act on. A reviewer is expected at the head while it has rounds left, when it already reviewed, is reviewing or
 * stopped at this head, or while its last verdict holds "Needs a person" points the user hasn't signed off. When none has rounds left, the first one is, and so is any whose last verdict left points open: their
 * verdicts carry over base merges, and anything else asks the user, so nothing goes through unreviewed. One that was
 * here only for such a request leaves with its sign-off, also if it stopped at this head by then, when another reviewer
 * covers the head.
 */
export function prReviewsAtHead(
  runs: ReadonlyArray<KeyedReviewRun & Pick<SailRun, "model" | "error" | "summary">>,
  linkId: string,
  headOid: string | null | undefined,
  slots: readonly ResolvedReviewer[],
  /** Where the PR goes now: a review of this head read against another branch doesn't count. */
  base?: ReviewedBase,
  /** What the user signed off on this PR (`signedOffOn`): those requests no longer count in any verdict. */
  signedOff: ReadonlySet<string> = new Set(),
): PrReviewsAtHead {
  if (!headOid || slots.length === 0) return { reviewers: [], pending: [], stopped: [], combined: null };
  const ofLink = runs.filter(
    (r) => r.automation === SAIL_REVIEW_PRS && !r.dryRun && parseReviewKey(r.dedupeKey, linkId) !== null,
  );
  const states = slots.map((slot) => {
    const rounds = reviewerRounds(runs, linkId, slot, headOid);
    const given = verdictAt(ofLink, linkId, slot.id, headOid, base);
    const review = given ? withSignOffs(given, signedOff) : null;
    const newest = ofLink.find((r) => atHeadKey(r.dedupeKey, linkId, slot.id, headOid));
    // A review still queued or running (here, or at an older head the PR has since left) has counted its round
    // already, so it keeps the reviewer expected until it finishes.
    const inFlight =
      !review &&
      ofLink.some(
        (r) =>
          (r.status === "queued" || r.status === "running") && parseReviewKey(r.dedupeKey, linkId)?.slotId === slot.id,
      );
    const newestReview = latestPrReview(ofLink, linkId, slot.id);
    const latest = newestReview && withSignOffs(newestReview, signedOff);
    const failed = !review && newest?.status === "failed";
    const outOfRounds = !review && newest?.status === "skipped" && newest.output?.[REVIEW_ROUNDS_USED_UP] === true;
    const stopped = failed || outOfRounds;
    // By title, as one from before `requests` keeps its requests in the verdict when it can't be settled (withSignOffs).
    const forPerson = notSignedOff(latest?.needsPerson ?? [], signedOff).length > 0;
    return {
      slot,
      state: review ? "done" : stopped ? "stopped" : "pending",
      review,
      rounds,
      stop: stopped
        ? {
            failed,
            reviewer: newest.model ?? (newest.status === "skipped" ? (latest?.reviewer ?? null) : null),
            reason: stopReason(newest.status === "failed" ? newest.error : newest.summary),
          }
        : null,
      atHead: review !== null || failed || inFlight,
      outOfRounds,
      roundsLeft: rounds.used < rounds.maxRounds,
      openBefore: (latest?.actionable ?? 0) > 0,
      // Points only the user can settle hold the PR whoever else still has rounds: the reviewer that raised them stays
      // expected, so a base merge carries them and a change asks the user, as with one reviewer.
      forPerson,
      signedOff: !forPerson && (newestReview?.needsPerson?.length ?? 0) > 0,
    } as const;
  });
  const anyLeft = states.some((s) => s.roundsLeft);
  const reviewed = states.some((s) => s.review !== null);
  const expected = (s: (typeof states)[number], i: number): boolean => {
    if (s.atHead || s.roundsLeft || s.forPerson) return true;
    // Only its request kept it here, and that is settled: whether it stopped at this head before the sign-off or never
    // ran makes no difference. With points of its own open, only a reviewer that can still review takes over from it.
    if (s.signedOff && (anyLeft || (reviewed && !s.openBefore))) return false;
    return s.outOfRounds || (!anyLeft && (i === 0 || s.openBefore));
  };
  const reviewers: ReviewerAtHead[] = states
    .filter(expected)
    .map(({ slot, state, review, rounds, stop }) => ({ slot, state, review, rounds, stop }));
  const pending = reviewers.filter((r) => r.state === "pending");
  const stopped = reviewers.filter((r) => r.state === "stopped");
  const reviews = reviewers.flatMap((r) => (r.review ? [r.review] : []));
  if (pending.length > 0 || reviews.length === 0) return { reviewers, pending, stopped, combined: null };
  const needsPerson = notSignedOff(
    reviews.flatMap((r) => r.needsPerson ?? []),
    signedOff,
  );
  const toFix = reviews.filter((r) => pointsToFix(r) > 0);
  // Who can review again after this head: a finished reviewer below its last round, or a stopped one with rounds left.
  const again = reviews.some((r) => r.round < r.maxRounds) || stopped.some((r) => r.rounds.used < r.rounds.maxRounds);
  // One reviewer's verdict stands as it was given: the review run decided it with what it knew.
  const handoff: PrReviewHandoff =
    reviews.length === 1 && stopped.length === 0
      ? reviews[0]!.handoff
      : toFix.length > 0
        ? again
          ? "fix"
          : "gave_up"
        : needsPerson.length > 0
          ? "needs_person"
          : "clean";
  return {
    reviewers,
    pending,
    stopped,
    combined: {
      handoff,
      actionable: reviews.reduce((sum, r) => sum + r.actionable, 0),
      needsPerson,
      reviews,
      toFix,
      key: combinedKey(reviews),
    },
  };
}

/**
 * The requests on one pull request that wait for the user's sign-off: those of each reviewer's verdict at the head, the
 * one `prReviewsAtHead` acts on (a branch can go back to a commit reviewed earlier), or of its newest finished review
 * while it has yet to look at the head, as it asks still.
 */
export const requestsWaiting = (
  runs: readonly KeyedReviewRun[],
  linkId: string,
  headOid: string | null | undefined,
  slots: ReadonlyArray<Pick<ResolvedReviewer, "id">>,
  base: ReviewedBase | undefined,
  signedOff: ReadonlySet<string>,
): string[] =>
  notSignedOff(
    slots.flatMap((slot) => {
      const atHead = headOid ? verdictAt(runs, linkId, slot.id, headOid, base) : undefined;
      return (atHead ?? latestPrReview(runs, linkId, slot.id))?.needsPerson ?? [];
    }),
    signedOff,
  );

/** Every request any finished review of the pull request has made, each once: what a sign-off can cover. */
export const requestsMade = (runs: readonly ReviewRun[], linkId: string): string[] =>
  notSignedOff(
    runs.flatMap((run) => {
      const review = prReviewOutput(run);
      return review?.linkId === linkId ? (review.needsPerson ?? []) : [];
    }),
    new Set(),
  );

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

/**
 * Fresh budgets one PR can be given for each budget (and for each head commit's attempts): retrying Fix PRs' notice
 * that it gave up grants one, so neither the user nor Orchestrate can keep a PR going for ever.
 */
export const FRESH_BUDGETS_PER_PR = 2;
