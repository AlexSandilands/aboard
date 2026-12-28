import type { InboxNotification } from "@repo/contracts";
import { useOpenTask } from "~/components/board/boardNavigation";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { useDialogs } from "~/state/ui";
import { notificationTarget } from "./notifications.logic";

/** Shows what a notification is about: its task, a part of Settings, or the tasks that wait to start. */
export function useShowNotification() {
  const openTask = useOpenTask();
  const openSettings = useOpenSettings();
  return (notification: Pick<InboxNotification, "taskId" | "kind">) => {
    const target = notificationTarget(notification);
    switch (target?.open) {
      case "task":
        void openTask(target.taskId);
        return;
      case "settings":
        openSettings(target.target);
        return;
      case "start_tasks":
        useDialogs.getState().openStartTasks();
    }
  };
}
