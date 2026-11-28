import { taskLabel } from "@repo/contracts";
import type { DeletableTask } from "~/state/ui";

/** The confirmation's wording for deleting `tasks` into a trash that keeps them `retentionDays` days. */
export function deleteConfirmText(
  tasks: ReadonlyArray<DeletableTask>,
  retentionDays: number,
  /** Whether the machine holding the one task picked can't be reached now. */
  holderOffline = false,
  /** Whether it is taken back without that machine, and deleted now. */
  force = false,
): { title: string; description: string; confirmLabel: string } {
  const one = tasks.length === 1 ? tasks[0]! : null;
  const days = `${retentionDays} day${retentionDays === 1 ? "" : "s"}`;
  const restore = `You can restore ${one ? "it" : "them"} from Settings → Recently deleted for ${days}.`;
  // A task a machine holds goes once the machine gives it back (remote-machines.md#archiving-deleting-and-moving-a-held-task).
  const holder = one?.hold?.machineName;
  const heldCount = tasks.filter((t) => t.hold).length;
  return {
    title: one ? `Delete ${taskLabel(one)}?` : `Delete ${tasks.length} tasks?`,
    description: one
      ? holder
        ? holderOffline && force
          ? `${holder} holds "${one.title}" and can't be reached now. It's taken back as this board last saw it, then goes to the trash with its plan, links and activity. ${restore}`
          : holderOffline
            ? `${holder} holds "${one.title}" and can't be reached now. It's deleted once ${holder} gives it back, with everything it did. ${restore}`
            : `${holder} gives "${one.title}" back first, with everything it did. Then it goes to the trash with its plan, links and activity. ${restore}`
        : one.kind === "epic"
          ? `"${one.title}" goes to the trash with its links and activity; its tasks stay on the board unless they go with it. ${restore}`
          : `"${one.title}" goes to the trash with its plan, links and activity. ${restore}`
      : `They go to the trash with their plans, links and activity.${
          heldCount === 0
            ? ""
            : heldCount === 1
              ? " The one a machine holds goes once the machine gives it back."
              : ` The ${heldCount} a machine holds go once it gives them back.`
        } ${restore}`,
    confirmLabel: one ? "Delete" : `Delete ${tasks.length} tasks`,
  };
}

/** The toast after a delete that waits for the machine holding the task. */
export function waitingDeleteToast(
  tasks: ReadonlyArray<DeletableTask>,
  waiting: ReadonlyArray<string>,
): { title: string; description: string } {
  const one = tasks.length === 1 ? tasks[0]! : null;
  const holder = one?.hold?.machineName;
  if (one && holder) {
    return {
      title: `${taskLabel(one)} is deleted once ${holder} gives it back`,
      description: "It stays on the board until then.",
    };
  }
  if (one)
    return {
      title: `${taskLabel(one)} is deleted once its tasks are back from their machine`,
      description: "It stays on the board until then.",
    };
  return {
    title: `${waiting.length} of them ${waiting.length === 1 ? "is" : "are"} deleted once their machine gives them back`,
    description: "They stay on the board until then.",
  };
}

/** The checkbox label for deleting an epic's `count` tasks with it, or null when there is nothing to ask. */
export function epicTasksLabel(tasks: ReadonlyArray<DeletableTask>, count: number): string | null {
  if (tasks.length !== 1 || tasks[0]!.kind !== "epic" || count === 0) return null;
  return count === 1 ? "Also delete its task" : `Also delete its ${count} tasks`;
}

/** The toast after a delete went through: what went, by number when it was one task. */
export function deletedToastTitle(tasks: ReadonlyArray<DeletableTask>, deleted: ReadonlyArray<string>): string {
  const one = tasks.length === 1 ? tasks[0]! : null;
  if (one && deleted.length <= 1) return `Deleted ${taskLabel(one)}`;
  if (one) return `Deleted ${taskLabel(one)} and its ${deleted.length - 1} task${deleted.length === 2 ? "" : "s"}`;
  return `Deleted ${deleted.length} tasks`;
}
