import type { Machine, SailActiveRun, TaskLink, TaskSummary } from "@repo/contracts";

/**
 * Whether the link is a thread or session with an agent at work in it. A thread that waits holds for its own subagents
 * or monitors, not for the user. "running" doesn't count: it is all Codex and Copilot say of a session that is open.
 */
function isWorkingLink(link: TaskLink): boolean {
  if (link.kind === "t3_thread") {
    const { snapshot } = link;
    if (!snapshot || snapshot.settled || snapshot.archived) return false;
    return snapshot.status === "working" || snapshot.status === "waiting";
  }
  return link.kind === "agent_session" && link.snapshot?.status === "busy";
}

/** A thread that waits for the user, unless it was put away. */
const isAskingThread = (link: TaskLink): boolean =>
  link.kind === "t3_thread" &&
  (link.snapshot?.status === "input" || link.snapshot?.status === "approval") &&
  !link.snapshot.settled &&
  !link.snapshot.archived;

/** A machine by both its ids: a task's hold names the board's own, a thread or session the machine's (`LinkMachine`). */
export type OfflineMachine = Pick<Machine, "id" | "instanceId">;

/**
 * Whether an agent is working on the task, which makes its card glow: in any of its threads and sessions, not only the
 * one the card shows, or in a Sail run that has started. What a machine that is offline last said is out of date, so it
 * doesn't count. Nor does a session T3 Code runs while a thread asks the user something: the thread is in the middle of
 * a turn then, so its session still says "busy".
 */
export function isAgentWorking(
  task: Pick<TaskSummary, "id" | "links"> & Partial<Pick<TaskSummary, "hold">>,
  runs: ReadonlyArray<Pick<SailActiveRun, "taskId" | "status">>,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): boolean {
  if (offlineMachines.some((machine) => machine.id === task.hold?.machineId)) return false;
  if (runs.some((run) => run.taskId === task.id && run.status === "running")) return true;
  const asking = task.links.some(isAskingThread);
  return task.links.some(
    (link) =>
      isWorkingLink(link) &&
      !(asking && link.kind === "agent_session" && link.snapshot?.inApp) &&
      !offlineMachines.some((machine) => isLinkOn(link, machine)),
  );
}

/** Whether the thread or session runs on the machine. For an epic's, which no machine holds, that is all there is to go by. */
export const isLinkOn = (link: TaskLink, machine: Pick<Machine, "instanceId">): boolean =>
  (link.kind === "t3_thread" || link.kind === "agent_session") && link.ref.machine?.id === machine.instanceId;
