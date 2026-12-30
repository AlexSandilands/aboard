import { ImagePreviewDialog } from "~/components/attachments/ImagePreviewDialog";
import { PlanTasksDialog } from "~/components/handoff/PlanTasksDialog";
import { SessionLaunchDialog } from "~/components/handoff/SessionLaunchDialog";
import { T3LaunchDialog } from "~/components/handoff/T3LaunchDialog";
import { TaskMenuDialogs } from "~/components/task/TaskMenuDialogs";
import { ApprovedTasksDialog } from "~/components/notifications/ApprovedTasksDialog";
import { MergePrDialog } from "~/components/merge/MergePrDialog";
import { SessionWarningDialog } from "~/components/sessions/SessionWarningDialog";
import { ViewDialog } from "~/components/views/ViewDialog";
import { LazyDialog } from "~/components/layout/LazyDialog";
import { loadable } from "~/lib/loadable.logic";
import { useDialogs } from "~/state/ui";

/** A script of its own, so the first download stays small; fetched ahead once the page is idle (`IDLE_CHUNKS`). */
const startTasksScript = loadable(() => import("~/components/sail/StartTasksDialog"));

function StartTasks() {
  const open = useDialogs((s) => s.startTasks);
  const close = useDialogs((s) => s.closeStartTasks);
  return (
    <LazyDialog
      page={startTasksScript}
      open={open}
      onClose={close}
      title="Start these tasks?"
      failedTitle="Couldn't load the tasks"
    >
      {({ StartTasksDialog }) => <StartTasksDialog />}
    </LazyDialog>
  );
}

/** App-level dialogs driven by useDialogs(). Mounted once at the root. */
export function AppDialogs() {
  return (
    <>
      <T3LaunchDialog />
      <SessionLaunchDialog />
      <PlanTasksDialog />
      <MergePrDialog />
      <StartTasks />
      <ApprovedTasksDialog />
      <SessionWarningDialog />
      <ImagePreviewDialog />
      <ViewDialog />
      <TaskMenuDialogs />
    </>
  );
}
