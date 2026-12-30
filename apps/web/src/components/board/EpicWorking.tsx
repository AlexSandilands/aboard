import type { TaskSummary } from "@repo/contracts";
import { useEffect, type RefObject } from "react";
import { markOffScreen } from "~/lib/offScreen";
import { useAgentWorking } from "./useAgentWorking";

/**
 * Whether an epic's header shows an agent at work: one works in one of its own sessions or, while its tasks are folded away, on one
 * of them. Unlike a card, a header is drawn while it is out of sight, so its spinners are told to stop there.
 */
export function useEpicWorking(
  header: RefObject<HTMLElement | null>,
  epic: TaskSummary,
  hiddenTasks: ReadonlyArray<TaskSummary>,
): boolean {
  const working = useAgentWorking([epic, ...hiddenTasks]);
  useEffect(() => (working && header.current ? markOffScreen(header.current) : undefined), [working, header]);
  return working;
}

/** Says so to screen readers, who don't get the mark, beside the epic's title. */
export const AgentWorkingText = () => <span className="sr-only">, agent working</span>;
