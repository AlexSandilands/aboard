import { useEffect, useState } from "react";
import { shownChecksWait, type TaskLink, type TaskSummary } from "@repo/contracts";

/**
 * When a PR without checks starts counting as passing (ms since the epoch), while the task waits on it, else null
 * (`shownChecksWait`). One timer ends it when the time passes, so a card whose wait is over costs nothing.
 */
export function useChecksWait(task: TaskSummary, link: Extract<TaskLink, { kind: "pr" }>): number | null {
  // Asked as of when the head was first seen, which is before any wait ends, so this doesn't change with the clock.
  const until = shownChecksWait(task, link, Date.parse(link.snapshot?.headSeenAt ?? link.createdAt));
  // The latest time known to have passed. The timer stores the end itself, since it may fire a moment early.
  const [passed, setPassed] = useState(() => Date.now());
  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(() => setPassed(until), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);
  return until !== null && until > passed ? until : null;
}
