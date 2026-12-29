import type { SailActiveRun, TaskLink, TaskSummary } from "@repo/contracts";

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

/**
 * The links with an agent at work in them. A session that T3 Code runs is left to the task's thread once that has a
 * status: a thread that asks the user something is in the middle of a turn, so its session still says "busy".
 */
export function workingLinks(links: ReadonlyArray<TaskLink>): TaskLink[] {
  const threadSpeaks = links.some((link) => link.kind === "t3_thread" && link.snapshot);
  return links.filter(
    (link) => isWorkingLink(link) && !(threadSpeaks && link.kind === "agent_session" && link.snapshot?.inApp),
  );
}

/**
 * Whether an agent is working on the task, which makes its card glow: in any of its threads and sessions, not only the
 * one the card shows, or in a Sail run that has started. What a machine that is offline last said is out of date, so it
 * doesn't count.
 */
export function isAgentWorking(
  task: Pick<TaskSummary, "id" | "links"> & Partial<Pick<TaskSummary, "hold">>,
  runs: ReadonlyArray<Pick<SailActiveRun, "taskId" | "status">>,
  offlineMachines: ReadonlyArray<string>,
): boolean {
  if (task.hold && offlineMachines.includes(task.hold.machineId)) return false;
  if (runs.some((run) => run.taskId === task.id && run.status === "running")) return true;
  return workingLinks(task.links).some((link) => !offlineMachines.includes(machineOf(link) ?? ""));
}

/** The machine a thread or session runs on, which for an epic's is the only one there is to go by. */
const machineOf = (link: TaskLink): string | undefined =>
  link.kind === "t3_thread" || link.kind === "agent_session" ? link.ref.machine?.id : undefined;
