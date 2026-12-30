import {
  hasSessionBeside,
  type Machine,
  type SailActiveRun,
  type SessionLink,
  type TaskLink,
  type TaskSummary,
  type ThreadLink,
} from "@repo/contracts";
import type { StatusLook } from "~/components/sessions/statusLook.logic";
import type { CardPart } from "./cardLayout.logic";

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
const isAskingThread = (link: TaskLink): link is ThreadLink =>
  link.kind === "t3_thread" &&
  (link.snapshot?.status === "input" || link.snapshot?.status === "approval") &&
  !link.snapshot.settled &&
  !link.snapshot.archived;

/** A machine by both its ids: a task's hold names the board's own, a thread or session the machine's (`LinkMachine`). */
export type OfflineMachine = Pick<Machine, "id" | "instanceId">;

/**
 * Whether an agent is working on the task, which its card then shows: in any of its threads and sessions, not only the
 * one the card shows, or in a Sail run that has started. What a machine that is offline last said is out of date, so it
 * doesn't count. Nor does the session of a thread that asks the user something: the thread is in the middle of a turn
 * then, so its session still says "busy". Nothing says which session is whose, so each asking thread takes one it may
 * be of (`hasSessionBeside`), and any session left over counts.
 */
export function isAgentWorking(
  task: Pick<TaskSummary, "id" | "links"> & Partial<Pick<TaskSummary, "hold">>,
  runs: ReadonlyArray<Pick<SailActiveRun, "taskId" | "status">>,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): boolean {
  if (offlineMachines.some((machine) => machine.id === task.hold?.machineId)) return false;
  if (runs.some((run) => run.taskId === task.id && run.status === "running")) return true;
  const working = task.links.filter(
    (link) => isWorkingLink(link) && !offlineMachines.some((machine) => isLinkOn(link, machine)),
  );
  if (working.some((link) => link.kind === "t3_thread")) return true;
  const sessions = working.filter((link): link is SessionLink => link.kind === "agent_session");
  return hasSessionBeside(sessions, task.links.filter(isAskingThread));
}

/**
 * Whether a card that is worked on needs a mark of its own beside its number, as its session badge doesn't spin: the user
 * took the badge off, it is of another session, or there is only a Sail run. Sail's badge doesn't count, since a full line
 * leaves it off. It never does that to a session badge that spins (`keptParts`).
 */
export const needsWorkingMark = (working: boolean, badge: Pick<StatusLook, "dotClass"> | null): boolean =>
  working && badge?.dotClass !== null;

/** The parts a full line may not leave off: a session badge that spins, as it is all that says an agent works there. */
export const keptParts = (badge: Pick<StatusLook, "dotClass"> | null): CardPart[] =>
  badge?.dotClass === null ? ["thread"] : [];

/** The same for a one-line card. It has no session badge, but Sail's, which spins, always fits there. */
export const needsCompactWorkingMark = (working: boolean, sailBadge: boolean): boolean => working && !sailBadge;

/** Whether the thread or session runs on the machine. For an epic's, which no machine holds, that is all there is to go by. */
export const isLinkOn = (link: TaskLink, machine: Pick<Machine, "instanceId">): boolean =>
  (link.kind === "t3_thread" || link.kind === "agent_session") && link.ref.machine?.id === machine.instanceId;
