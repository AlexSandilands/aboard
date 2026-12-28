import { STATUS_LABELS, taskLabel, TASK_STATUSES, type TaskSummary } from "@repo/contracts";
import { CheckIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useBoardContext } from "~/components/board/BoardContext";
import { linkHandlers } from "~/components/board/CardLinks";
import { useSetTaskStatus } from "~/components/task/useSetTaskStatus";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useReadOnly } from "~/state/connection";
import { announceMoved } from "./announceMoved";
import { needsPlanToMove } from "./list.logic";
import { StatusMark } from "./StatusMark";

/** The menu that moves a task to another status, opened by `trigger`: a button without a name, which this gives it. */
export function MoveMenu({
  task,
  trigger,
  align = "start",
}: {
  task: TaskSummary;
  trigger: ReactElement;
  align?: "start" | "end";
}) {
  const readOnly = useReadOnly();
  const label = `Move ${taskLabel(task)}. It is in ${STATUS_LABELS[task.status]}`;
  return (
    <Menu>
      <MenuTrigger render={trigger} disabled={readOnly || !!task.archivedAt} aria-label={label} {...linkHandlers} />
      {/* Its clicks bubble through React to the row it is in, which would open the task. */}
      <MenuPopup align={align} className="min-w-52" {...linkHandlers}>
        <MoveItems task={task} />
      </MenuPopup>
    </Menu>
  );
}

function MoveItems({ task }: { task: TaskSummary }) {
  const { openPlanEditor } = useBoardContext();
  const setStatus = useSetTaskStatus(
    task,
    () => openPlanEditor(task.id),
    (status) => announceMoved(task, status),
  );
  const needsPlan = needsPlanToMove(task);
  return (
    <MenuGroup>
      <MenuGroupLabel>Move {taskLabel(task)} to</MenuGroupLabel>
      {TASK_STATUSES.map(({ value, label }) => {
        const current = value === task.status;
        return (
          <MenuItem
            key={value}
            aria-current={current || undefined}
            className="max-md:min-h-11"
            onClick={() => setStatus(value)}
          >
            <StatusMark status={value} />
            <MenuItemLabel>{label}</MenuItemLabel>
            {current ? (
              <span className="ms-auto ps-3">
                <CheckIcon aria-hidden className="size-3.5" />
              </span>
            ) : needsPlan ? (
              <span className="ms-auto ps-3 text-xs text-muted-foreground">Needs a plan</span>
            ) : null}
          </MenuItem>
        );
      })}
    </MenuGroup>
  );
}
