import {
  taskLabel,
  taskTarget,
  type MergeMethod,
  type MergePrInput,
  type TaskLink,
  type TaskTarget,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { MergeClaims } from "../../services/mergeClaims.ts";
import type { LinksService, TasksService } from "../../services/types.ts";
import { toAppError, type TargetMergeInput, type EpicMergeInput, type GitHost } from "./gitHost.ts";
import type { GitHosts } from "./gitHosts.ts";
import { messageOf } from "../util.ts";

// The board's merges, on any git host: the panel's merge button, Sail's merges into an epic's branch and
// those of a task flagged for auto-merge into its target branch, the default one included. The guards here are the board's own; the host only reads and merges.

/** Sail was about to merge where it never may. Nothing was merged. */
export class MergeTargetError extends AppError {
  constructor(message: string) {
    super("VALIDATION", message);
    this.name = "MergeTargetError";
  }
}

/**
 * The PR was merged before this merge got to it: by hand, by a machine's Sail, by another of the board's paths. The
 * refresh that found it has moved the task on, so it is finished, not failed (ADR 0034).
 */
export class AlreadyMergedError extends AppError {
  constructor(number: number) {
    super("CONFLICT", `PR #${number} was merged already`);
    this.name = "AlreadyMergedError";
  }
}

/**
 * The guard on every merge the board makes on its own (docs/decisions/0008-autopilot-engine.md): only into the branch
 * the board says the task goes into (`target`, contracts' `taskTarget` as it is now), never into whatever the PR happens
 * to have as its base. `expectedBase` is the base the merge was decided for, and the rest is what the host says just
 * before the merge, so a PR retargeted, a default branch renamed or a branch deleted since the last poll is caught.
 * - `into: "epic"` (the default), Sail's merges of an epic's tasks: only the epic's branch, and never the default branch.
 * - `into: "target"`, a task the user flagged for auto-merge: the target somebody named, or with none the default branch.
 *   Whether it may go into the default branch is the caller's to ask as well (TargetMergeInput.stillAllowed).
 */
export function checkSailMergeTarget(check: {
  base: string;
  expectedBase: string;
  defaultBranch: string | null;
  /** False once the host says the base branch was deleted. */
  baseExists?: boolean;
  target: Pick<TaskTarget, "branch" | "source">;
  into?: "epic" | "target";
}): void {
  const { base, expectedBase, defaultBranch, target } = check;
  if (defaultBranch === null) {
    throw new MergeTargetError("Can't tell the repository's default branch, so the board won't merge");
  }
  if (check.into === "target") {
    if (target.source === "epic") {
      throw new MergeTargetError(`The task goes into its epic's branch ${target.branch} now, not ${expectedBase}`);
    }
    if (target.branch === null && expectedBase !== defaultBranch) {
      throw new MergeTargetError(
        `The PR targets ${expectedBase}, not the default branch (${defaultBranch}), and the task has no target branch of its own`,
      );
    }
    if (target.branch !== null && expectedBase !== target.branch) {
      throw new MergeTargetError(`The PR targets ${expectedBase}, but the task goes into ${target.branch} now`);
    }
  } else {
    if (base === defaultBranch || expectedBase === defaultBranch) {
      throw new MergeTargetError(`Sail never merges an epic's task into the default branch (${defaultBranch})`);
    }
    if (target.source !== "epic" || target.branch !== expectedBase) {
      throw new MergeTargetError(`${expectedBase} isn't the branch of the task's epic, so Sail won't merge into it`);
    }
  }
  if (base !== expectedBase) throw new MergeTargetError(`The PR now merges into ${base}, not ${expectedBase}`);
  if (check.baseExists === false) {
    throw new MergeTargetError(`${base}, the branch the PR goes into, no longer exists`);
  }
}

/**
 * The methods to try for a merge into an epic's branch, best first: a merge commit keeps each task's commits, so it
 * is used wherever the repository allows it; a repository that doesn't gets a squash, then a rebase.
 */
export function epicMergeMethods(allowed: readonly MergeMethod[]): MergeMethod[] {
  return (["merge", "squash", "rebase"] as const).filter((m) => allowed.includes(m));
}

/** "3 unresolved review conversations". */
export const describeUnresolved = (count: number): string =>
  `${count} unresolved review conversation${count === 1 ? "" : "s"}`;

/** Merge states in which the host merges at once rather than waiting, as `gh pr merge --auto` treats them. */
const IMMEDIATELY_MERGEABLE = new Set(["clean", "has_hooks", "unstable"]);

type PrLink = Extract<TaskLink, { kind: "pr" }>;
type RefPrLink = PrLink & { ref: NonNullable<PrLink["ref"]> };

export interface PrMerges {
  /** Merges a Review task's PR, or turns auto-merge on or off, then refreshes it. Throws AppError. */
  merge(link: TaskLink, input: MergePrInput): Promise<void>;
  /**
   * Sail's merge of a task's PR into its epic's integration branch, at `headOid`, once checkSailMergeTarget
   * passes on what the host says now. Then refreshes the link, which moves the task to Done. Throws MergeTargetError
   * for a target it may never merge into, AppError for anything else the host refuses.
   */
  mergeIntoEpicBranch(link: TaskLink, input: EpicMergeInput): Promise<{ method: MergeMethod }>;
  /**
   * The merge of a flagged task's PR into its target branch (merge_task_pr's, and Merge ready PRs'), at `headOid`, once
   * checkSailMergeTarget (into "target") passes on what the host says now. Then refreshes the link. Throws
   * MergeTargetError for any other base, AppError for anything else the host refuses.
   */
  mergeIntoTarget(link: TaskLink, input: TargetMergeInput): Promise<void>;
}

/**
 * GitHub's refusal to let a login write `.github/workflows` without the Workflows permission (an app) or the workflow
 * scope (gh's token): merging such a PR writes them to the base branch. Whether Cortex's app asks for that permission
 * is the owner's call (ADR 0034), so until then such a PR is merged by hand.
 */
const WORKFLOW_REFUSAL = /refusing to allow an? .+ to create or update workflow/i;
export const WORKFLOW_REFUSED =
  "GitHub won't let the board's GitHub login change workflow files, and this PR changes some under " +
  ".github/workflows: merge it on GitHub, or give that login the Workflows permission (the server's GitHub App) " +
  "or the workflow scope (gh)";

/** Who each path's claim names, in the refusal a second merge gets. */
const CLAIMED_BY = {
  button: "the Merge button",
  epic: "Sail",
  target: "an auto-merge of the task",
} as const;

export function createPrMerges(deps: {
  hosts: GitHosts;
  tasks: () => Pick<TasksService, "summary">;
  links: () => Pick<LinksService, "get">;
  /** One merge per task at a time (ADR 0034); each path claims the task before it asks the host. */
  claims: () => Pick<MergeClaims, "claim">;
  /** Reads the link again and stores it; logs rather than throws when `quiet`. */
  refresh(link: RefPrLink, opts?: { quiet?: boolean }): Promise<void>;
}): PrMerges {
  const { hosts } = deps;
  /** "GitHub", or each kind's name when there are several. */
  const kindLabels = () =>
    hosts
      .all()
      .map((h) => h.definition.label)
      .join(" or ");

  /** The host serving a PR link, signed in, or why it can't be merged. */
  const hostOf = async (link: RefPrLink, notHosted: () => AppError): Promise<GitHost> => {
    const host = await hosts.resolve(link.ref.host);
    if (!host) throw notHosted();
    await host.requireSignedIn(link.ref.host);
    return host;
  };

  /** Runs `merge` under the task's merge claim, through the refresh that shows what it did. */
  const claimed = async <T>(link: TaskLink, by: string, merge: () => Promise<T>): Promise<T> => {
    const release = deps.claims().claim(link.taskId, by, taskLabel(deps.tasks().summary(link.taskId)));
    try {
      return await merge();
    } finally {
      release();
    }
  };

  /**
   * Shows the new head (or whatever the host now says) before reporting why it failed, as an AppError. A PR that turns
   * out merged already is AlreadyMergedError: the refresh has finished its task.
   */
  const failed = async (link: RefPrLink, error: unknown): Promise<never> => {
    await deps.refresh(link).catch(() => {});
    const now = deps.links().get(link.id);
    if (now.kind === "pr" && now.snapshot?.state === "merged") throw new AlreadyMergedError(link.ref.number);
    if (WORKFLOW_REFUSAL.test(messageOf(error))) throw new AppError("VALIDATION", WORKFLOW_REFUSED);
    throw toAppError(error);
  };

  /**
   * A board-made merge at the checked head, once checkSailMergeTarget passes on what the host says now. With
   * `method` it merges that way; without, it takes the repository's allowed methods as the host says now
   * (epicMergeMethods) and moves to the next when the host refuses one as not allowed. Returns the method that merged.
   */
  const mergeChecked = async (
    link: TaskLink,
    input: {
      into: "epic" | "target";
      base: string;
      headOid: string;
      method?: MergeMethod;
      stillAllowed?: TargetMergeInput["stillAllowed"];
    },
  ): Promise<{ method: MergeMethod }> => {
    const notHosted = () => new AppError("VALIDATION", `Only a ${kindLabels()} pull request can be merged`);
    if (link.kind !== "pr" || !link.ref) throw notHosted();
    const pr = link as RefPrLink;
    const host = await hostOf(pr, notHosted);
    const label = host.definition.label;
    let merged: MergeMethod;
    try {
      const target = await host.mergeTarget(pr.ref);
      /** The guard on what the host just said, and the board's own answer, both as they are at the moment of asking. */
      const checkAllowed = () => {
        checkSailMergeTarget({
          base: target.base,
          expectedBase: input.base,
          defaultBranch: target.defaultBranch,
          baseExists: target.baseExists,
          target: taskTarget(deps.tasks().summary(link.taskId)),
          into: input.into,
        });
        input.stillAllowed?.(target.base === target.defaultBranch);
      };
      checkAllowed();
      if (target.state !== "open") throw new AppError("CONFLICT", `The PR is ${target.state}`);
      if (target.headOid !== input.headOid) {
        throw new AppError("CONFLICT", `The PR moved on to ${target.headOid.slice(0, 7)} since it was checked`);
      }
      // An admin's account may merge past branch rules (a required approval, an out-of-date branch); except into a branch
      // the board made for an epic, it only merges what the host would let anyone merge.
      const state = target.mergeState ?? "unknown";
      const { boardMade } = taskTarget(deps.tasks().summary(link.taskId));
      if (!boardMade && !IMMEDIATELY_MERGEABLE.has(state)) {
        const unresolved = pr.snapshot?.unresolvedThreads ?? 0;
        const shown = state.toUpperCase();
        throw new AppError(
          "VALIDATION",
          state === "unknown"
            ? `${label} is still working out whether the PR can be merged: try again in a minute`
            : state === "blocked" && unresolved > 0
              ? `${label} says the PR can't be merged yet (${shown}): it has ${describeUnresolved(unresolved)}, and the repository may require them resolved, or a branch rule such as a required approval isn't met`
              : `${label} says the PR can't be merged yet (${shown}): a branch rule such as a required approval or an up-to-date branch isn't met`,
        );
      }
      const methods = input.method ? [input.method] : epicMergeMethods(target.mergeMethods);
      if (methods.length === 0) {
        throw new AppError("VALIDATION", "The repository allows no merge method (merge commit, squash or rebase)");
      }
      // Asked immediately before each send, after the host's token is in hand: nothing awaits between it and the merge.
      merged = await host.mergeAt(pr.ref, target, methods, checkAllowed);
    } catch (error) {
      // Show the new head, or the PR merged or closed by hand, so the next check doesn't try the old head again.
      return failed(pr, error);
    }
    await deps.refresh(pr, { quiet: true });
    return { method: merged };
  };

  return {
    async merge(link, input) {
      const notHosted = () => new AppError("VALIDATION", `Only ${kindLabels()} pull requests can be merged from here`);
      // Everything that needs no host comes first, so a refusal never spawns its CLI.
      if (link.kind !== "pr" || !link.ref) throw notHosted();
      const pr = link as RefPrLink;
      const task = deps.tasks().summary(link.taskId);
      if (task.status !== "review") throw new AppError("VALIDATION", "Only a task in Review can merge its PR");
      const snapshot = link.snapshot;
      if (!snapshot) throw new AppError("VALIDATION", "Refresh the PR before merging it");
      // The snapshot may be older than the app's current grant, which is what counts here.
      const known = hosts.forHost(link.ref.host);
      const canMerge = (await known?.mergeAllowed?.(link.ref)) ?? snapshot.canMerge;
      if (!canMerge) {
        const label = known?.definition.label ?? kindLabels();
        throw new AppError("VALIDATION", `The signed-in ${label} account can't merge this PR`);
      }
      if (input.action !== "disable_auto" && !snapshot.mergeMethods?.includes(input.method!)) {
        throw new AppError("VALIDATION", `This repository doesn't allow ${input.method} merges`);
      }
      // Turning auto-merge off merges nothing, so it needs no claim.
      const run = async () => {
        const host = await hostOf(pr, notHosted);
        try {
          await host.merge(pr.ref, { ...input, expectedHeadOid: snapshot.headOid ?? null });
        } catch (error) {
          try {
            return await failed(pr, error);
          } catch (refusal) {
            // Merged meanwhile from elsewhere: what the user asked for is done.
            if (refusal instanceof AlreadyMergedError) return;
            throw refusal;
          }
        }
        await deps.refresh(pr, { quiet: true });
      };
      await (input.action === "disable_auto" ? run() : claimed(link, CLAIMED_BY.button, run));
    },
    mergeIntoEpicBranch(link, input) {
      // A merge commit where the repository allows one, so the epic's branch keeps each task's commits; else the
      // method its settings do allow.
      return claimed(link, CLAIMED_BY.epic, () =>
        mergeChecked(link, { into: "epic", base: input.base, headOid: input.headOid }),
      );
    },
    async mergeIntoTarget(link, input) {
      await claimed(link, CLAIMED_BY.target, () =>
        mergeChecked(link, {
          into: "target",
          base: input.base,
          headOid: input.headOid,
          method: input.method,
          stillAllowed: input.stillAllowed,
        }),
      );
    },
  };
}
