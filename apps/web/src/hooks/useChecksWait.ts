import { shownChecksWait, type TaskLink, type TaskSummary } from "@repo/contracts";

import { useNow } from "./useNow";

/**
 * When a PR without checks starts counting as passing (ms since the epoch), while the task waits on it, else null
 * (`shownChecksWait`). Follows the clock only during the wait, so it goes away by itself when the time passes.
 */
export function useChecksWait(task: TaskSummary, link: Extract<TaskLink, { kind: "pr" }>): number | null {
  // Any time before the wait ends says whether there is one to follow, so an old reading only starts the clock.
  const waiting = shownChecksWait(task, link, Date.parse(link.snapshot?.headSeenAt ?? link.createdAt)) !== null;
  const now = useNow(5_000, waiting);
  return shownChecksWait(task, link, now.getTime());
}
