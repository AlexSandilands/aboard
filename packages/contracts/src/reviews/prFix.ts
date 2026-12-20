import { z } from "zod";
import { STATUS_LABELS } from "../derive.ts";
import { prMergeAction, type PrMergeAction } from "./merge.ts";
import type { PrSnapshot, TaskStatus } from "../schemas.ts";

// "Fix in →" on a PR link: start a session on the PR's own branch to fix what is wrong with it. The prompt is Fix PRs'
// (docs/features/github-prs.md#fixing-a-pr-by-hand); this is the shared rule for what the PR row offers.

/** What is wrong with a PR that a session could fix. */
export type PrProblem = "checks" | "conflict" | "changes";

/**
 * What is wrong with the PR now. Only an open or draft PR in the base repository has anything to fix: a fork's branch
 * isn't on `origin`, so there is nowhere to push. Needs the head the fix starts from.
 */
export function prProblems(snapshot: PrSnapshot | null | undefined): PrProblem[] {
  if (!snapshot || (snapshot.state !== "open" && snapshot.state !== "draft") || snapshot.isCrossRepository) return [];
  if (!snapshot.headRef || !snapshot.headOid) return [];
  return [
    ...(snapshot.checks === "failing" ? ["checks" as const] : []),
    ...(snapshot.mergeable === "conflicting" ? ["conflict" as const] : []),
    ...(snapshot.reviewDecision === "changes_requested" ? ["changes" as const] : []),
  ];
}

/**
 * Whether Sail's PR automations (Fix PRs, Review PRs) act on a task's PRs by themselves: only once the task has
 * started, In Progress or Review. A Backlog or Planned task may link a PR it is about (one to fix before it merges,
 * say) without anyone having picked the work up. Fix in → (by hand) doesn't ask this.
 */
export const prAutomationsApply = (status: TaskStatus): boolean => status === "in_progress" || status === "review";

/** Said when a run is skipped because its task isn't started (`prAutomationsApply`), or has finished meanwhile. */
export const notStartedSummary = (number: number, status: TaskStatus): string =>
  status === "done" ? `#${number} is Done` : `#${number} isn't started (${STATUS_LABELS[status]})`;

/** What Sail's Fix PRs is doing about the PR, as far as the board can tell. */
export type PrSailState = "fixing" | "gave_up";

/** The start of the Needs attention message and run summary when Fix PRs gave up on PR #`number`. */
export const fixGaveUpPrefix = (number: number): string => `Sail gave up on PR #${number}:`;

/** Whether an attention message says Fix PRs gave up on PR #`number`. Runs from before Sail had its name count. */
export const saysFixGaveUp = (message: string, number: number): boolean =>
  message.startsWith(fixGaveUpPrefix(number)) || message.startsWith(`Autopilot gave up on PR #${number}:`);

/** The start of the dedupe key of every Fix PRs run on the PR link `linkId` (`fix:pr:<link>:<head>:<triggers>`). */
export const fixRunKeyPrefix = (linkId: string): string => `fix:pr:${linkId}:`;

/**
 * The start of the dedupe key of every run in which Fix PRs resolved threads it had fixed, with no agent
 * (`fix:resolve:<link>:<head>:<threads>`).
 */
export const FIX_RESOLVE_KEY_PREFIX = "fix:resolve:";

/**
 * The start of the dedupe key of every run recording whether a Fix PRs attempt on people's comments ended in no action
 * (so it used no attempt) or did something (`fix:verdict:<link>:<run id>:no_action|acted`). It starts no agent.
 */
export const FIX_VERDICT_KEY_PREFIX = "fix:verdict:";

/** The merge buttons: `armed` is a badge and a menu item of its own, not a slot. */
export type PrMergeButton = Exclude<PrMergeAction, "armed">;

/** What the PR row shows in its one action slot, and what moves into its ⌄ menu. */
export interface PrRowSlot {
  primary: { kind: "merge"; action: PrMergeButton } | { kind: "fix" } | { kind: "sail"; state: PrSailState } | null;
  menu: {
    /** The merge button that gave way to something else. */
    merge: PrMergeButton | null;
    /** "Fix in →", when the slot shows something else. */
    fix: boolean;
  };
}

/**
 * The one action slot of a PR row, in order: with something to fix, **Fix in →** takes the slot and Merge moves into
 * the menu; when Sail's Fix PRs is on for the task and says what it is doing (`sail`), its state takes the
 * slot and Fix in moves into the menu too, so the user can still step in by hand; with nothing to fix, **Merge** as
 * before. Done tasks aren't fixed, as Sail doesn't.
 */
export function prRowSlot(input: {
  taskStatus: TaskStatus;
  snapshot: PrSnapshot | null | undefined;
  /** The link has a repository and number, which the fix prompt is built from, and the task isn't an epic (its sessions start from its tasks). */
  canFix: boolean;
  /** Fix PRs' state for the task, or null when it is off or has nothing to say. */
  sail: PrSailState | null;
}): PrRowSlot {
  const action = prMergeAction(input.taskStatus, input.snapshot);
  const merge: PrMergeButton | null = action === "merge" || action === "auto" ? action : null;
  const fixable = input.canFix && input.taskStatus !== "done" && prProblems(input.snapshot).length > 0;
  if (!fixable) return { primary: merge ? { kind: "merge", action: merge } : null, menu: { merge: null, fix: false } };
  if (input.sail) {
    return { primary: { kind: "sail", state: input.sail }, menu: { merge, fix: true } };
  }
  return { primary: { kind: "fix" }, menu: { merge, fix: false } };
}

/** `GET /api/links/:id/fix`: what "Fix in →" starts a session with. */
export const PrFixInfo = z.object({
  /** The PR's head branch: where the fix is pushed, and what a session's worktree starts from. */
  branch: z.string(),
  headOid: z.string(),
  number: z.number().int(),
  /** The PR's problems now, which the prompt lists. */
  problems: z.array(z.enum(["checks", "conflict", "changes"])),
  /** Fix PRs' prompt for them, for a user who is watching. */
  prompt: z.string(),
});
export type PrFixInfo = z.infer<typeof PrFixInfo>;
