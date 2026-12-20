import { EPIC_BRANCH_PREFIX, taskLabel, type MergeMethod, type MergePrInput, type TaskLink } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { MergeClaims } from "../../services/mergeClaims.ts";
import type { LinksService, TasksService } from "../../services/types.ts";
import { toAppError, type DefaultBranchMergeInput, type EpicMergeInput, type GitHost } from "./gitHost.ts";
import type { GitHosts } from "./gitHosts.ts";
import { messageOf } from "../util.ts";

// The board's merges, on any git host: the panel's merge button, Sail's merges into an epic's branch and
// merge_task_pr's into the default branch. The guards here are the board's own; the host only reads and merges.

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
 * it was asked for. Sail's merges (`into: "epic"`, the default) must go into an epic's integration branch and
 * never into the default branch. merge_task_pr, for a task the user flagged for auto-merge, is the one path that
 * merges into the default branch (`into: "default"`), and only there. Checked against what the host says just before
 * the merge, so a PR retargeted since the last poll is caught.
 */
export function checkSailMergeTarget(target: {
  base: string;
  expectedBase: string;
  defaultBranch: string | null;
  into?: "epic" | "default";
}): void {
  if (target.defaultBranch === null) {
    throw new MergeTargetError("Can't tell the repository's default branch, so the board won't merge");
  }
  if (target.into === "default") {
    if (target.expectedBase !== target.defaultBranch) {
      throw new MergeTargetError(
        `The PR targets ${target.expectedBase}, not the default branch (${target.defaultBranch}): merge_task_pr only merges into the default branch`,
      );
    }
    if (target.base !== target.expectedBase) {
      throw new MergeTargetError(`The PR now merges into ${target.base}, not ${target.expectedBase}`);
    }
    return;
  }
  if (target.base === target.defaultBranch || target.expectedBase === target.defaultBranch) {
    throw new MergeTargetError(`Sail never merges into the default branch (${target.defaultBranch})`);
  }
  if (!target.expectedBase.startsWith(EPIC_BRANCH_PREFIX)) {
    throw new MergeTargetError(`Sail only merges into an epic's integration branch, not ${target.expectedBase}`);
  }
  if (target.base !== target.expectedBase) {
    throw new MergeTargetError(`The PR now merges into ${target.base}, not the epic's branch ${target.expectedBase}`);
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
   * merge_task_pr's merge of a task's PR into the default branch, at `headOid`, once checkSailMergeTarget (into
   * "default") passes on what the host says now. Then refreshes the link. Throws MergeTargetError for any other base,
   * AppError for anything else the host refuses.
   */
  mergeIntoDefaultBranch(link: TaskLink, input: DefaultBranchMergeInput): Promise<void>;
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
  default: "an auto-merge into the default branch",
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
      into: "epic" | "default";
      base: string;
      headOid: string;
      method?: MergeMethod;
      stillAllowed?: (() => void) | undefined;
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
      checkSailMergeTarget({
        base: target.base,
        expectedBase: input.base,
        defaultBranch: target.defaultBranch,
        into: input.into,
      });
      if (target.state !== "open") throw new AppError("CONFLICT", `The PR is ${target.state}`);
      if (target.headOid !== input.headOid) {
        throw new AppError("CONFLICT", `The PR moved on to ${target.headOid.slice(0, 7)} since it was checked`);
      }
      // An admin's account may merge past branch rules (a required approval, an out-of-date branch); into the
      // default branch the board only merges what the host would let anyone merge.
      const state = target.mergeState ?? "unknown";
      if (input.into === "default" && !IMMEDIATELY_MERGEABLE.has(state)) {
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
      merged = await host.mergeAt(pr.ref, target, methods, input.stillAllowed);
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
      const canMerge = known?.mergeAllowed ? await known.mergeAllowed(link.ref) : snapshot.canMerge;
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
    async mergeIntoDefaultBranch(link, input) {
      await claimed(link, CLAIMED_BY.default, () =>
        mergeChecked(link, {
          into: "default",
          base: input.base,
          headOid: input.headOid,
          method: input.method,
          stillAllowed: input.stillAllowed,
        }),
      );
    },
  };
}
