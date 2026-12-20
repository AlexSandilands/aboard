import { clockTime } from "../gitHosts.ts";
import type { TaskLink, TaskSummary } from "../schemas.ts";

// How long "no checks" on a pull request isn't yet taken as passing: the merge gate (the server's sail/mergeGate.ts),
// get_task and the web all read it here, so what the board shows is what the gate does.

/**
 * How long a head must have gone without any check reporting before "no checks" counts as passing. GitHub reports none
 * for the first moments after a push, before the workflows register.
 */
export const NO_CHECKS_WAIT_MS = 10 * 60_000;

/** The same wait in a repository known to have no CI (`PrSnapshot.noCi`). */
export const NO_CI_WAIT_MS = 60_000;

type WaitingLink = Pick<Extract<TaskLink, { kind: "pr" }>, "createdAt" | "syncedAt" | "snapshot">;

/**
 * When an open PR without checks starts counting as passing (ms since the epoch), or null when it isn't waiting for
 * any: it has checks, isn't open, or has waited long enough.
 *
 * `noCi` shortens the wait only once the PR was read again after the short wait ended, so what was read before checks
 * could have registered never counts. Until that read the time returned is already past. `seen` is when the board first
 * saw the head, for a caller that knows better than a snapshot stored before it held that (`headSeenSince`).
 */
export function checksWait(
  link: WaitingLink,
  now: number,
  seen = Date.parse(link.snapshot?.headSeenAt ?? link.createdAt),
): number | null {
  const { snapshot } = link;
  if (snapshot?.state !== "open" || snapshot.checks !== "none") return null;
  const full = seen + NO_CHECKS_WAIT_MS;
  if (now >= full) return null;
  if (!snapshot.noCi) return full;
  const short = seen + NO_CI_WAIT_MS;
  return now >= short && link.syncedAt !== null && Date.parse(link.syncedAt) >= short ? null : short;
}

/**
 * The same time when it is worth showing: the task is in Review and its PR is one the board may merge by itself
 * (flagged for auto-merge, or in an epic that delivers through an integration branch), and the time is still to come.
 */
export function shownChecksWait(
  task: Pick<TaskSummary, "kind" | "status" | "autoMerge" | "integrationBranch">,
  link: WaitingLink,
  now: number,
): number | null {
  if (task.kind === "epic" || task.status !== "review") return null;
  if (task.autoMerge !== true && task.integrationBranch === null) return null;
  const until = checksWait(link, now);
  return until !== null && until > now ? until : null;
}

/** What the board says of that wait. "Passes", not "merges": a review or a conflict can still hold the merge. */
export const checksWaitText = (until: number): string =>
  `No checks yet, passes at ${clockTime(new Date(until).toISOString())}`;
