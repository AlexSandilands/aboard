import { ImagePreviewDialog } from "~/components/attachments/ImagePreviewDialog";
import { TaskMenuDialogs } from "~/components/task/TaskMenuDialogs";
import { ApprovedTasksDialog } from "~/components/notifications/ApprovedTasksDialog";
import { MergePrDialog } from "~/components/merge/MergePrDialog";
import { SessionWarningDialog } from "~/components/sessions/SessionWarningDialog";
import { ViewDialog } from "~/components/views/ViewDialog";
import { LazyDialog } from "~/components/layout/LazyDialog";
import { loadable } from "~/lib/loadable.logic";
import { useDialogs } from "~/state/ui";

/** Scripts of their own, so the first download stays small; fetched ahead once the page is idle (`IDLE_CHUNKS`). */
const t3LaunchScript = loadable(() => import("~/components/handoff/T3LaunchDialog"));
const sessionLaunchScript = loadable(() => import("~/components/handoff/SessionLaunchDialog"));
const planTasksScript = loadable(() => import("~/components/handoff/PlanTasksDialog"));
const commandAskScript = loadable(() => import("~/components/commands/CommandAskDialog"));
const startTasksScript = loadable(() => import("~/components/sail/StartTasksDialog"));

function T3Launch() {
  const open = useDialogs((s) => s.t3Launch !== null);
  const close = useDialogs((s) => s.closeT3Launch);
  return (
    <LazyDialog
      page={t3LaunchScript}
      open={open}
      onClose={close}
      title="Start in T3 Code"
      failedTitle="Couldn't load the thread's settings"
    >
      {({ T3LaunchDialog }) => <T3LaunchDialog />}
    </LazyDialog>
  );
}

function SessionLaunch() {
  const open = useDialogs((s) => s.sessionLaunch !== null);
  const close = useDialogs((s) => s.closeSessionLaunch);
  return (
    <LazyDialog
      page={sessionLaunchScript}
      open={open}
      onClose={close}
      title="Start a session"
      failedTitle="Couldn't load the session's settings"
    >
      {({ SessionLaunchDialog }) => <SessionLaunchDialog />}
    </LazyDialog>
  );
}

function PlanTasks() {
  const open = useDialogs((s) => s.planPicker !== null);
  const close = useDialogs((s) => s.closePlanPicker);
  return (
    <LazyDialog
      page={planTasksScript}
      open={open}
      onClose={close}
      title="Plan tasks"
      failedTitle="Couldn't load the tasks"
    >
      {({ PlanTasksDialog }) => <PlanTasksDialog />}
    </LazyDialog>
  );
}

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

function CommandAsk() {
  const open = useDialogs((s) => s.commandAsk !== null);
  const close = useDialogs((s) => s.closeCommandAsk);
  return (
    <LazyDialog
      page={commandAskScript}
      open={open}
      onClose={close}
      title="A command waits for your yes"
      failedTitle="Couldn't load the request"
    >
      {({ CommandAskDialog }) => <CommandAskDialog />}
    </LazyDialog>
  );
}

/** App-level dialogs driven by useDialogs(). Mounted once at the root. */
export function AppDialogs() {
  return (
    <>
      <T3Launch />
      <SessionLaunch />
      <PlanTasks />
      <MergePrDialog />
      <StartTasks />
      <CommandAsk />
      <ApprovedTasksDialog />
      <SessionWarningDialog />
      <ImagePreviewDialog />
      <ViewDialog />
      <TaskMenuDialogs />
    </>
  );
}
