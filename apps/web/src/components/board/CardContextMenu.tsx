import { TASK_STATUSES, type TaskSummary } from "@repo/contracts";
import { CheckIcon, MoveRightIcon, SquareCheckIcon, TerminalIcon } from "lucide-react";
import type { ReactNode } from "react";

import { canStartT3Thread, showHandoffActions } from "~/components/handoff/handoff.logic";
import { HandoffMenuItems } from "~/components/handoff/HandoffActions";
import { announceMoved } from "~/components/list/announceMoved";
import { TaskMenuItems } from "~/components/task/TaskMenuItems";
import { useSetTaskStatus } from "~/components/task/useSetTaskStatus";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { ContextMenu, ContextMenuPopup, ContextMenuTrigger } from "~/components/ui/context-menu";
import { MenuItem, MenuItemLabel, MenuSeparator, MenuSub, MenuSubPopup, MenuSubTrigger } from "~/components/ui/menu";
import { useReadOnly } from "~/state/connection";
import { useBoardPick } from "~/state/ui";
import { AutomationMenuItems } from "./AutomationMenuItems";
import { useBoardContext } from "./BoardContext";
import { useCloseTask, useSelectedTaskId } from "./boardNavigation";
import { BulkMenuItems } from "./BulkMenuItems";
import { isBulkMenu } from "./bulkMenu.logic";
import { useLongPress } from "./useLongPress";
import { usePickedTasks } from "./usePickedTasks";

/**
 * Right-click, the Menu key or Shift+F10 on a card opens its menu: Move to, then the panel's More menu.
 * The trigger draws no box of its own (`contents`), so the card's layout and drag handling stay as they were; the
 * popup mounts only while open, so a board of cards carries one menu's worth of hooks, not hundreds.
 *
 * On touch a long press opens it, unless `longPressPicks`: then that picks the card, as in the phone's list, which has
 * the menu under its ⋯ button.
 */
export function CardContextMenu({
  task,
  longPressPicks = false,
  children,
}: {
  task: TaskSummary;
  longPressPicks?: boolean;
  children: ReactNode;
}) {
  const longPress = useLongPress(() => useBoardPick.getState().togglePicked(task.id));
  return (
    <ContextMenu disabled={useReadOnly()}>
      <ContextMenuTrigger render={<div className="contents" />} {...(longPressPicks ? longPress : undefined)}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuPopup>
        <CardMenuItems task={task} />
      </ContextMenuPopup>
    </ContextMenu>
  );
}

/** The bulk menu when the card is one of two or more picked, else the card's own. The pick is read as the menu opens. */
function CardMenuItems({ task }: { task: TaskSummary }) {
  const picked = useBoardPick((s) => s.picked);
  const tasks = usePickedTasks();
  return isBulkMenu(picked, task.id) && tasks.length >= 2 ? (
    <BulkMenuItems tasks={tasks} />
  ) : (
    <SingleMenuItems task={task} />
  );
}

/** One card's own menu. Without `moves` where the statuses are listed above it already (the phone's ⋯). */
export function SingleMenuItems({ task, moves = true }: { task: TaskSummary; moves?: boolean }) {
  // A finger has no Ctrl key, so this is how it starts to pick where a long press opens the menu.
  const touch = useMediaQuery({ pointer: "coarse" });
  const { openPlanEditor, projects, view, t3, settings } = useBoardContext();
  const closeTask = useCloseTask();
  const selectedTaskId = useSelectedTaskId();
  const setStatus = useSetTaskStatus(
    task,
    () => openPlanEditor(task.id),
    view === "list" ? (status) => announceMoved(task, status) : undefined,
  );
  return (
    <TaskMenuItems
      task={task}
      projects={projects}
      onOpenPlanEditor={() => openPlanEditor(task.id)}
      // The card is already in view, so Jump to card has nothing to do here.
      omit={["jump"]}
      // Deleting the task whose panel is open closes the panel, like deleting from the panel does.
      onDeleted={task.id === selectedTaskId ? () => void closeTask() : undefined}
      leading={
        // An epic's status follows its tasks, so there is nothing to move.
        task.kind === "epic" ? null : (
          <>
            {touch ? (
              <MenuItem onClick={() => useBoardPick.getState().togglePicked(task.id)}>
                <SquareCheckIcon />
                Select
              </MenuItem>
            ) : null}
            {moves ? (
              <MenuSub>
                <MenuSubTrigger>
                  <MoveRightIcon />
                  Move to
                </MenuSubTrigger>
                <MenuSubPopup>
                  {TASK_STATUSES.map((status) => (
                    <MenuItem
                      key={status.value}
                      disabled={status.value === task.status}
                      onClick={() => setStatus(status.value)}
                    >
                      <MenuItemLabel>{status.label}</MenuItemLabel>
                      {status.value === task.status ? <CheckIcon className="ms-auto size-3.5" /> : null}
                    </MenuItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
            ) : null}
            {showHandoffActions(task) ? (
              <MenuSub>
                <MenuSubTrigger>
                  <TerminalIcon />
                  Hand off
                </MenuSubTrigger>
                <MenuSubPopup>
                  <HandoffMenuItems
                    task={task}
                    canStartT3={canStartT3Thread(
                      task,
                      projects.find((p) => p.id === task.projectId),
                      t3,
                      settings,
                    )}
                  />
                </MenuSubPopup>
              </MenuSub>
            ) : null}
            <AutomationMenuItems tasks={[task]} />
            <MenuSeparator />
          </>
        )
      }
    />
  );
}
