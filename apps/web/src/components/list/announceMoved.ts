import { STATUS_LABELS, taskLabel, type TaskStatus, type TaskSummary } from "@repo/contracts";
import { toastManager } from "~/components/ui/toast";

/** Says where a moved task went: in the list it leaves the section or the page it was moved from, so nothing shows it. */
export function announceMoved(task: Pick<TaskSummary, "number" | "numberPrefix">, status: TaskStatus) {
  toastManager.add({ type: "success", title: `${taskLabel(task)} moved to ${STATUS_LABELS[status]}` });
}
