import { taskLabel } from "@repo/contracts";
import { lazy, Suspense, useState } from "react";

import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { useBoards } from "~/state/boards";
import { useDeleteTasks, useResolveTask, useRestoreTasks } from "~/state/mutations";
import { useSettings, useTaskDetail } from "~/state/queries";
import { useDialogs, type DeletableTask } from "~/state/ui";
import { CloseTaskDialog } from "./CloseTaskDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { closeEpicConfirmText } from "./resolution.logic";
import { deleteConfirmText, deletedToastTitle, epicTasksLabel } from "./deleteTasks.logic";

// Opened rarely, and never on a server with one board.
const MoveTasksDialog = lazy(() => import("./MoveTasksDialog").then((module) => ({ default: module.MoveTasksDialog })));

/**
 * The dialogs a task's menu opens: the panel's More menu and the card context menu both close when an item is
 * picked, so the dialogs live here at the root instead of inside either menu.
 */
export function TaskMenuDialogs() {
  const closeTaskAs = useDialogs((s) => s.closeTaskAs);
  const deleting = useDialogs((s) => s.deleteTask);
  // Keep the last tasks while the confirmation animates out, so its title doesn't blank.
  const [shown, setShown] = useState(deleting);
  if (deleting && deleting !== shown) setShown(deleting);
  const [shownClose, setShownClose] = useState(closeTaskAs);
  if (closeTaskAs && closeTaskAs !== shownClose) setShownClose(closeTaskAs);

  return (
    <>
      <CloseTaskDialog
        tasks={shownClose?.tasks ?? []}
        resolution={closeTaskAs?.resolution ?? null}
        onOpenChange={(open) => !open && useDialogs.getState().closeCloseTaskAs()}
      />
      <CloseEpicDialog />
      <DeleteTasksDialog open={deleting !== null} tasks={shown?.tasks ?? []} onDeleted={shown?.onDeleted} />
      <MoveTasks />
    </>
  );
}

/** Kept here, not in the panel or the menu, so it still says where the tasks went once they have left the board. */
function MoveTasks() {
  const moving = useDialogs((s) => s.moveTasks);
  const list = useBoards().data;
  if (!moving || !list) return null;
  return (
    <Suspense fallback={null}>
      <MoveTasksDialog moving={moving} list={list} onClose={() => useDialogs.getState().closeMoveTasks()} />
    </Suspense>
  );
}

/** Confirms closing an epic whose open tasks close with it, as won't do. */
function CloseEpicDialog() {
  const confirm = useDialogs((s) => s.closeEpic);
  // Keep the last epic while the confirmation animates out, so its text doesn't blank.
  const [shown, setShown] = useState(confirm);
  if (confirm && confirm !== shown) setShown(confirm);
  const { mutateAsync: resolveTask } = useResolveTask();
  const text = shown ? closeEpicConfirmText(shown.epic, shown.open, shown.resolution, shown.by) : null;
  return (
    <ConfirmDialog
      open={confirm !== null}
      onOpenChange={(next) => !next && useDialogs.getState().closeCloseEpic()}
      title={text?.title ?? ""}
      description={text?.description ?? ""}
      confirmLabel={text?.confirmLabel ?? "Close"}
      onConfirm={() => {
        if (!shown) return;
        return resolveTask({
          id: shown.epic.id,
          resolution: shown.resolution,
          ...(shown.by ? { byTask: shown.by.id } : {}),
        });
      }}
    >
      <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto text-sm" aria-label="Tasks closed with it">
        {shown?.open.map((task) => (
          <li key={task.id} className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{taskLabel(task)}</span>
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
          </li>
        ))}
      </ul>
    </ConfirmDialog>
  );
}

/** Confirms a delete into the trash, then offers Undo in the toast. */
function DeleteTasksDialog({
  open,
  tasks,
  onDeleted,
}: {
  open: boolean;
  tasks: DeletableTask[];
  onDeleted: (() => void) | undefined;
}) {
  const retentionDays = useSettings().data?.trashRetentionDays ?? 30;
  // An epic's detail lists all its tasks, archived ones too, which the delete takes with it.
  const epic = tasks.length === 1 && tasks[0]!.kind === "epic" ? tasks[0]! : null;
  const epicTasks = useTaskDetail(open ? epic?.id : null).data?.children.length ?? 0;
  const [withTasks, setWithTasks] = useState(false);
  // A new confirmation starts unticked, not with the last one's choice. Not a remount (a key): the toast's Undo and
  // the delete's onSuccess belong to this instance.
  const [openFor, setOpenFor] = useState(tasks);
  if (open && openFor !== tasks) {
    setOpenFor(tasks);
    setWithTasks(false);
  }
  const { mutate: restore } = useRestoreTasks({ doing: "Restoring…" });
  const { mutateAsync: deleteTasks, isPending: isDeleting } = useDeleteTasks({ errorTitle: "Couldn't delete" });
  const text = deleteConfirmText(tasks, retentionDays);
  const label = epicTasksLabel(tasks, epicTasks);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => !next && useDialogs.getState().closeDeleteTask()}
      title={text.title}
      description={text.description}
      confirmLabel={text.confirmLabel}
      onConfirm={() => {
        if (tasks.length === 0) return;
        const picked = tasks;
        return deleteTasks(
          { ids: picked.map((t) => t.id), withTasks: label !== null && withTasks },
          {
            onSuccess: ({ deleted }) => {
              // The question first: the panel's closing animation would draw the board over it.
              useDialogs.getState().closeDeleteTask();
              onDeleted?.();
              if (deleted.length === 0) return;
              toastManager.add({
                type: "success",
                title: deletedToastTitle(picked, deleted),
                actionProps: { children: "Undo", onClick: () => restore(deleted) },
              });
            },
          },
        );
      }}
    >
      {label ? (
        <label className="flex items-center justify-between gap-3 text-sm">
          {label}
          <Switch checked={withTasks} disabled={isDeleting} onCheckedChange={setWithTasks} />
        </label>
      ) : null}
    </ConfirmDialog>
  );
}
