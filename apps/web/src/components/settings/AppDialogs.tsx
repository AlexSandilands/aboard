import { ImagePreviewDialog } from "~/components/attachments/ImagePreviewDialog";
import { PlanTasksDialog } from "~/components/handoff/PlanTasksDialog";
import { SessionLaunchDialog } from "~/components/handoff/SessionLaunchDialog";
import { T3LaunchDialog } from "~/components/handoff/T3LaunchDialog";
import { TaskMenuDialogs } from "~/components/task/TaskMenuDialogs";
import { ApprovedTasksDialog } from "~/components/notifications/ApprovedTasksDialog";
import { StartTasksDialog } from "~/components/sail/StartTasksDialog";
import { MergePrDialog } from "~/components/merge/MergePrDialog";
import { SessionWarningDialog } from "~/components/sessions/SessionWarningDialog";
import { ViewDialog } from "~/components/views/ViewDialog";

/** App-level dialogs driven by useDialogs(). Mounted once at the root. */
export function AppDialogs() {
  return (
    <>
      <T3LaunchDialog />
      <SessionLaunchDialog />
      <PlanTasksDialog />
      <MergePrDialog />
      <StartTasksDialog />
      <ApprovedTasksDialog />
      <SessionWarningDialog />
      <ImagePreviewDialog />
      <ViewDialog />
      <TaskMenuDialogs />
    </>
  );
}
