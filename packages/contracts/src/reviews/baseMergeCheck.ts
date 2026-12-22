import { z } from "zod";
import { defineMachineOperation, MAX_OPERATION_TIMEOUT_MS } from "../fleet/machineOperations.ts";
import { CheckToRun, ObservedCheck, PROJECT_CHECKS_MAX } from "../projectChecks.ts";
import { VerifyRun } from "../repoVerify.ts";

// Review PRs' base-merge check on a machine (docs/guide/sail.md#review-prs): when a PR's head moved since its last
// verdict, a machine with the project's checkout tells how it moved, and when it only merged the base branch in, checks
// the merged head before Cortex keeps that verdict. Cortex sends commits, branch names and the project's accepted checks;
// the verify step's command is read from the repository at the merged head there, never sent, and counts only while the
// PR leaves the base's verify file as it is (ADR 0047).

const Oid = z.string().regex(/^[0-9a-f]{40,64}$/, "is a full commit id");

/** A branch as git names it, and nothing git would read as an option or a range. */
const Branch = z
  .string()
  .min(1)
  .max(250)
  .regex(/^[A-Za-z0-9._/+@-]+$/, "is a branch name")
  .refine((name) => !name.startsWith("-") && !name.includes("..") && !name.endsWith(".lock"), "is a branch name");

/**
 * `pr.base-merge-check`: in the project's checkout on the machine, fetches the PR's base and head branches and classifies
 * the move from `before` (the head the last verdict was about) to `after`. When it only merged `base` in with nothing
 * resolved by hand, it checks `after` out in a worktree of its own, runs `checks` there, then the repository's verify
 * step as committed at `after`, and removes the worktree. When the verify file at `after` isn't the one on
 * `origin/<base>` (added, removed or changed), the PR changes its own gate: it says so and runs nothing.
 */
export const PR_BASE_MERGE_CHECK_OPERATION = defineMachineOperation({
  id: "pr.base-merge-check",
  scopes: ["project"],
  args: z.object({
    pr: z.object({ number: z.number().int().positive(), headRef: Branch }),
    before: Oid,
    after: Oid,
    /** The branch the PR merges into, read as `origin/<base>`. */
    base: Branch,
    /** The project's accepted checklist; empty when it has none or it is off. */
    checks: z.array(CheckToRun).max(PROJECT_CHECKS_MAX),
  }),
  // The verify step may take up to an hour, as a job may at most.
  timeoutMs: MAX_OPERATION_TIMEOUT_MS,
  // Sent under a fixed id per move, so a second reviewer of the same PR joins the check rather than running it twice.
  joinsRunningOnly: true,
});

/** The longest reason a machine gives for a move that isn't a base merge. */
export const HEAD_MOVE_REASON_MAX = 1_000;
/** The merge commits of one move: a PR merges its base in a few times, never thousands. */
const Merges = z.array(Oid).max(1_000);

/** How a PR's head moved since its last verdict (sail/headMove.ts), as the machine read it. */
export const HeadMoveResult = z.discriminatedUnion("kind", [
  /** Only merges of the base branch, each exactly what git merges on its own. */
  z.object({ kind: z.literal("base_merge_clean"), merges: Merges }),
  /** Only merges of the base branch, at least one not what git merges on its own: conflicts resolved, or edits. */
  z.object({ kind: z.literal("base_merge_resolved"), merges: Merges, resolved: Merges }),
  /** Anything else: commits of the PR's own, a rewrite, a merge of some other branch. */
  z.object({ kind: z.literal("changed"), reason: z.string().max(HEAD_MOVE_REASON_MAX) }),
]);
export type HeadMoveResult = z.infer<typeof HeadMoveResult>;

/**
 * `pr.base-merge-check`'s result. `checks` and `verify` are null unless the move was a clean base merge, and when
 * `verifyChanged`: the PR changes the step that would vouch for it, so nothing was run. Either the verify file at the
 * merged head isn't the one on the base branch (compared ignoring case, as a Mac's or Windows' disk reads a path), or
 * the PR's own changes touch a file the step's command names: `verifyChangedFile` says which.
 */
export const BaseMergeCheckResult = z.object({
  headMove: HeadMoveResult,
  verifyChanged: z.boolean(),
  /** The file that makes `verifyChanged`, as git spells it: the verify file, or a file its command names. */
  verifyChangedFile: z.string().max(1_000).nullable().default(null),
  /** The checklist's checks run at the merged head; null when none were sent or none ran. */
  checks: z.array(ObservedCheck).nullable(),
  verify: VerifyRun.nullable(),
});
export type BaseMergeCheckResult = z.infer<typeof BaseMergeCheckResult>;

/** The job id of one move's check: the same for every reviewer of the PR, so they share one run. */
export const baseMergeJobId = (args: { before: string; after: string }): string =>
  `base-merge-${args.before.slice(0, 12)}-${args.after.slice(0, 12)}`;
