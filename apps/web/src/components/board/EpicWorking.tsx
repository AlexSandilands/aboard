import type { TaskSummary } from "@repo/contracts";
import { useEffect, type RefObject } from "react";
import { markOffScreen } from "~/lib/offScreen";
import { needsEpicMark } from "./agentWorking.logic";
import { useAgentWorking, useOfflineMachines } from "./useAgentWorking";

/**
 * Whether an epic's header shows an agent at work: one works in one of its own sessions or, while its tasks are folded away, on one
 * of them. `mark` is whether it ends in a mark of its own, as none of its badges spins for that. Unlike a card, a header is
 * drawn while it is out of sight, so its spinners are told to stop there.
 */
export function useEpicWorking(
  header: RefObject<HTMLElement | null>,
  epic: TaskSummary,
  hiddenTasks: ReadonlyArray<TaskSummary>,
): { working: boolean; mark: boolean } {
  const offline = useOfflineMachines();
  const own = useAgentWorking([epic]);
  const hidden = useAgentWorking(hiddenTasks);
  const working = own || hidden;
  useEffect(() => (working && header.current ? markOffScreen(header.current) : undefined), [working, header]);
  return { working, mark: needsEpicMark(epic, own, hidden, offline) };
}

/** Says so to screen readers, who don't get the mark, beside the epic's title. */
export const AgentWorkingText = () => <span className="sr-only">, agent working</span>;
