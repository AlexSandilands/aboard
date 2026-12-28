import type { InboxNotification } from "@repo/contracts";
import { useOpenTask } from "~/components/board/boardNavigation";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { caughtUp } from "~/state/hiddenPage";
import { useDialogs } from "~/state/ui";
import { notificationTarget } from "./notifications.logic";

/** Shows what a notification is about: its task, a part of Settings, or the tasks that wait to start or were approved. */
export function useShowNotification() {
  const openTask = useOpenTask();
  const openSettings = useOpenSettings();
  return (notification: Pick<InboxNotification, "taskId" | "kind" | "tasks">) => {
    const target = notificationTarget(notification);
    switch (target?.open) {
      case "task":
        void openTask(target.taskId);
        return;
      case "settings":
        openSettings(target.target);
        return;
      case "approved_tasks":
        useDialogs.getState().openApprovedTasks(target.tasks);
        return;
      case "start_tasks":
        // The window ticks the tasks that wait as it opens. A pop-up's click can come before the page counts as shown.
        void caughtUp().then(() => useDialogs.getState().openStartTasks());
    }
  };
}
