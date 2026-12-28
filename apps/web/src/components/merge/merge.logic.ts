import type { MergeMethod, PrMergeAction, PrRef } from "@repo/contracts";

/** Key for the per-repo last-picked method: the same repo on two hosts is two repos. */
export const mergeRepoKey = (ref: PrRef): string => `${ref.host}/${ref.repo}`.toLowerCase();

/** GitHub's own names for the methods, as its merge button shows them. */
export const MERGE_METHOD_LABEL: Record<MergeMethod, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
};

/** The dialog's wording for a merge now or turning on auto-merge; `busy` when something is at work on the task. */
export function mergeDialogCopy(
  action: Exclude<PrMergeAction, "armed">,
  busy = false,
): {
  title: string;
  confirm: string;
  pending: string;
  explain: string;
} {
  return action === "auto"
    ? {
        title: "Enable auto-merge",
        confirm: "Enable auto-merge",
        pending: "Enabling…",
        explain: "GitHub merges it once the required checks pass and reviews are in. The task moves to Done then.",
      }
    : {
        title: "Merge pull request",
        confirm: busy ? "Merge anyway" : "Merge",
        pending: "Merging…",
        explain: "The task moves to Done once GitHub reports the merge. The branch isn't deleted.",
      };
}

/** What the dialog warns with when it couldn't ask the server what is at work on the task. */
export const MERGE_BUSY_UNCHECKED = "Couldn't check whether anything is at work on the task";

/** The dialog's warning when something is at work on the task: what the server said, and what merging now means. */
export const mergeBusyWarning = (busy: string): string =>
  busy === MERGE_BUSY_UNCHECKED
    ? `${busy}. If an agent or a Sail run is, merging now finishes the task under it.`
    : `${busy}. Merging now finishes the task under it: whatever it does next won't be in this pull request.`;

/** Label of the panel row's merge button. */
export const mergeButtonLabel = (action: Exclude<PrMergeAction, "armed">): string =>
  action === "auto" ? "Enable auto-merge" : "Merge";

/** The card's Merge, which is an icon. `number` says which PR it is of, on a task with several. */
export const mergeChipLabel = (action: Exclude<PrMergeAction, "armed">, number?: number): string =>
  number === undefined
    ? mergeButtonLabel(action)
    : action === "auto"
      ? `Enable auto-merge for #${number}`
      : `Merge #${number}`;
