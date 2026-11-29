import { taskLabel, type Project, type ProjectWaiting, type TaskSummary } from "@repo/contracts";
import { listText } from "~/components/task/runOn.logic";

// A project's archive or delete waits for the tasks of it a machine holds
// (docs/features/remote-machines.md#archiving-or-deleting-a-project-with-held-tasks). What the settings page says
// about it, before asking and while it waits.

/** The project's tasks a machine holds, as the board shows them: their labels and the machines holding them. */
export interface HeldInProject {
  tasks: string[];
  machines: string[];
}

export function heldInProject(
  tasks: readonly Pick<TaskSummary, "projectId" | "number" | "numberPrefix" | "hold">[],
  projectId: string,
): HeldInProject {
  const held = tasks
    .filter((t) => t.projectId === projectId && t.hold)
    .toSorted((a, b) => (a.numberPrefix ?? "").localeCompare(b.numberPrefix ?? "") || a.number - b.number);
  return {
    tasks: held.map((t) => taskLabel(t)),
    machines: [...new Set(held.map((t) => t.hold!.machineName))],
  };
}

/** "once engine gives back #1 and #2", or "once #1 is back from its machine" when the machines aren't known. */
function onceBack(held: HeldInProject): string {
  if (held.machines.length === 0) {
    return `once ${listText(held.tasks)} ${held.tasks.length === 1 ? "is" : "are"} back from its machine`;
  }
  const gives = held.machines.length === 1 ? "gives" : "give";
  return `once ${listText(held.machines)} ${gives} back ${listText(held.tasks)}`;
}

/** The notice while it waits: "Deleted once engine gives back #1 and #2". */
export function projectWaitingText(waiting: ProjectWaiting): string {
  return `${waiting.action === "delete" ? "Deleted" : "Archived"} ${onceBack(waiting)}`;
}

/** The toast once the archive or delete was asked and waits; null when it was done at once. */
export function projectWaitToast(
  answer: Pick<Project, "title" | "waiting"> | undefined,
): { title: string; description: string } | null {
  const waiting = answer?.waiting;
  if (!waiting) return null;
  return {
    title: `${answer.title} is ${waiting.action === "delete" ? "deleted" : "archived"} ${onceBack(waiting)}`,
    description: "It stays on the board until then. Cancel it from the project's settings.",
  };
}

/** What the delete dialog adds when tasks of the project are held: null when none is. */
export function heldDeleteNote(held: HeldInProject): string | null {
  if (held.tasks.length === 0) return null;
  const holder = held.machines.length > 0 ? listText(held.machines) : "A machine";
  const holds = held.machines.length > 1 ? "hold" : "holds";
  return `${holder} ${holds} ${listText(held.tasks)}: the project is deleted once ${held.tasks.length === 1 ? "it is" : "they are"} back, and stays on the board until then.`;
}
