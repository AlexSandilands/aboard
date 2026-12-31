import {
  hasSessionBeside,
  SAIL_FIX_PRS,
  type Machine,
  type SailActiveRun,
  type SessionLink,
  type TaskLink,
  type TaskSummary,
  type ThreadLink,
} from "@repo/contracts";
import type { StatusLook } from "~/components/sessions/statusLook.logic";
import type { CardPart } from "./cardLayout.logic";
import { activityLinks, type ActivityLink } from "./cardLinks.logic";

/**
 * Whether the link is a thread or session with an agent at work in it. A thread that waits holds for its own subagents
 * or monitors, not for the user. "running" doesn't count: it says no more than that the session is open.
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

/** What is at work on a task: one of its threads or sessions, and Sail. */
export interface AtWork {
  link: ActivityLink | null;
  sail: boolean;
}

const isAway = (task: { hold?: TaskSummary["hold"] }, offlineMachines: ReadonlyArray<OfflineMachine>): boolean =>
  offlineMachines.some((machine) => machine.id === task.hold?.machineId);

/** Whether a Sail run on the task has started, as far as its machine can still say. */
export const isSailWorking = (
  task: Pick<TaskSummary, "id"> & Partial<Pick<TaskSummary, "hold">>,
  runs: ReadonlyArray<Pick<SailActiveRun, "taskId" | "status">>,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): boolean => !isAway(task, offlineMachines) && runs.some((run) => run.taskId === task.id && run.status === "running");

/**
 * Whether Sail's fix of the task's pull request isn't going yet, or can't be told to be: its run is queued, or the task's machine
 * is offline. A fix handed to a thread has no run left, and goes on there.
 */
export function isFixStill(
  task: Pick<TaskSummary, "id"> & Partial<Pick<TaskSummary, "hold">>,
  runs: ReadonlyArray<Pick<SailActiveRun, "taskId" | "status" | "automation">>,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): boolean {
  const fixes = runs.filter((run) => run.taskId === task.id && run.automation === SAIL_FIX_PRS);
  return isAway(task, offlineMachines) || (fixes.length > 0 && fixes.every((run) => run.status === "queued"));
}

/**
 * The thread or session of the task an agent is at work in: any of them, not only the one the card shows. What a machine that is
 * offline last said is out of date, so it doesn't count. Nor does the session of a thread that asks the user something: the
 * thread is in the middle of a turn then, so its session still says "busy". Nothing says which session is whose, so each asking
 * thread takes one it may be of (`hasSessionBeside`), and any session left over counts.
 */
export function workingLink(
  task: Pick<TaskSummary, "links"> & Partial<Pick<TaskSummary, "hold">>,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): ActivityLink | null {
  if (isAway(task, offlineMachines)) return null;
  const working = task.links.filter((link): link is ActivityLink => isLinkWorking(link, offlineMachines));
  const thread = working.find((link) => link.kind === "t3_thread");
  if (thread) return thread;
  const sessions = working.filter((link): link is SessionLink => link.kind === "agent_session");
  const asking = task.links.filter(isAskingThread);
  if (!hasSessionBeside(sessions, asking)) return null;
  // One that no asking thread can be of, if there is one. Otherwise any of them may be the one left over.
  return sessions.find((session) => hasSessionBeside([session], asking)) ?? sessions[0] ?? null;
}

/** Whether an agent is working on the task, which its card then shows: in a thread or session, or in a Sail run that has started. */
export const isAgentWorking = (
  task: Pick<TaskSummary, "id" | "links"> & Partial<Pick<TaskSummary, "hold">>,
  runs: ReadonlyArray<Pick<SailActiveRun, "taskId" | "status">>,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): boolean => isSailWorking(task, runs, offlineMachines) || workingLink(task, offlineMachines) !== null;

/**
 * What a card marks beside its number, as none of its badges says it: an agent whose session badge doesn't spin (the user took
 * the badge off, or it is of another session), or Sail where the user took its badge off.
 */
export function workingMark(
  { link, sail }: AtWork,
  badge: Pick<StatusLook, "dotClass"> | null,
  sailOff: boolean,
): ActivityLink | "sail" | null {
  if (badge?.dotClass === null) return null;
  return link ?? (sail && sailOff ? "sail" : null);
}

/**
 * The parts a full line may not leave off, as they are all that says something works there: a session badge that spins, else
 * Sail's while no agent has a mark. Never both, since they have to fit on the narrowest card.
 */
export function keptParts({ link, sail }: AtWork, badge: Pick<StatusLook, "dotClass"> | null): CardPart[] {
  if (badge?.dotClass === null) return ["thread"];
  return sail && !link ? ["sail"] : [];
}

/**
 * Whether an epic's header needs a mark of its own: an agent works on a task folded away in it, or on the epic itself but in no
 * thread or session the header shows, whose badge would spin.
 */
export const needsEpicMark = (
  epic: Pick<TaskSummary, "links">,
  epicWorking: boolean,
  hiddenWorking: boolean,
  offlineMachines: ReadonlyArray<OfflineMachine>,
): boolean =>
  hiddenWorking || (epicWorking && !activityLinks(epic.links).some((link) => isLinkWorking(link, offlineMachines)));

/** Whether this thread or session is at work, which one on a machine that is offline can't say. */
export const isLinkWorking = (link: TaskLink, offlineMachines: ReadonlyArray<OfflineMachine>): boolean =>
  isWorkingLink(link) && !offlineMachines.some((machine) => isLinkOn(link, machine));

/** Whether the thread or session runs on the machine. For an epic's, which no machine holds, that is all there is to go by. */
export const isLinkOn = (link: TaskLink, machine: Pick<Machine, "instanceId">): boolean =>
  (link.kind === "t3_thread" || link.kind === "agent_session") && link.ref.machine?.id === machine.instanceId;
