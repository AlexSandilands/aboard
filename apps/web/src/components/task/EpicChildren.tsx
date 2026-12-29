import { taskLabel, describeEpicRollup, TASK_STATUSES, type TaskDetail, type TaskSummary } from "@repo/contracts";
import { CircleCheckIcon, CircleDashedIcon, CircleDotIcon, CircleIcon, FilterIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { AttentionIcon } from "~/components/board/attention";
import { topAttention } from "~/components/board/board.logic";
import { StatusMark } from "~/components/sessions/SessionParts";
import { useStatusLook } from "~/components/sessions/useStatusLook";
import { isActiveThread } from "./links.logic";
import { useOpenTask } from "~/components/board/boardNavigation";
import { EpicRollupBar } from "~/components/board/EpicRollupBar";
import { TaskSegments } from "~/components/board/TaskProgress";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { usePalette } from "~/state/ui";
import { OneRow, StateWord } from "~/components/shared/OneRow";
import { epicChildGroups, showOnBoardToggle } from "./epic.logic";
import { CardGroup } from "~/components/shared/CardGroup";
import { EditingControls } from "~/components/layout/OfflineBanner";

/**
 * An epic's panel shows this where a task shows where it's up to: the roll-up, then each child grouped by
 * status with its progress, current step, attention and live thread status.
 */
export function EpicChildren({
  task,
  boardFilter,
  onFilter,
}: {
  task: TaskDetail;
  /** The epic the board is filtered to, if any. */
  boardFilter: string | null;
  onFilter: (epicId: string | null) => void;
}) {
  const openTask = useOpenTask();
  const showOnBoard = showOnBoardToggle(task.id, boardFilter);
  const rollup = task.rollup;
  const groups = epicChildGroups(task.children);
  const buttons = (
    <div className={"-me-1.75 ms-auto flex shrink-0 items-center gap-1"}>
      {task.children.length > 0 ? (
        <Button
          variant={showOnBoard.pressed ? "ghost" : "ghost-muted"}
          size="xs"
          aria-pressed={showOnBoard.pressed}
          className={cn(showOnBoard.pressed && "text-foreground")}
          onClick={() => onFilter(showOnBoard.next)}
        >
          <FilterIcon />
          {showOnBoard.label}
        </Button>
      ) : null}
      <EditingControls>
        <Button
          variant="ghost-muted"
          size="xs"
          onClick={() =>
            usePalette.getState().openPalette({ kind: "new-task", projectId: task.projectId, epicId: task.id })
          }
        >
          <PlusIcon />
          Add task
        </Button>
      </EditingControls>
    </div>
  );
  return (
    <section aria-label="Tasks" className="space-y-2.5">
      <div className="flex min-h-7 items-center gap-3 px-3 sm:px-4">
        <h3 className="text-sm font-normal text-foreground/70">Tasks</h3>
        {buttons}
      </div>
      <CardGroup>
        {rollup ? (
          <div className="flex min-h-11 py-2 items-center gap-3 px-3 sm:px-4">
            <EpicRollupBar rollup={rollup} className="w-28 shrink-0" />
            <span className="min-w-0 text-xs text-muted-foreground">{describeEpicRollup(rollup)}</span>
          </div>
        ) : null}
        {groups.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
            No tasks yet. Add one here, or set a task&apos;s epic from its panel or over MCP.
          </p>
        ) : (
          groups.map(({ status, tasks }) => (
            <section key={status} aria-label={STATUS_LABEL[status]} className="px-3 pt-2 pb-1.5 sm:px-4">
              <h4 className="flex min-h-7 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                {STATUS_LABEL[status]} <span className="font-normal tabular-nums">{tasks.length}</span>
              </h4>
              <ul>
                {tasks.map((child) => (
                  <li key={child.id}>
                    <ChildRow task={child} onOpen={() => void openTask(child.id)} />
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </CardGroup>
    </section>
  );
}

const STATUS_LABEL = Object.fromEntries(TASK_STATUSES.map((s) => [s.value, s.label])) as Record<
  TaskSummary["status"],
  string
>;

const STATUS_ICON: Record<TaskSummary["status"], ReactNode> = {
  backlog: <CircleDashedIcon />,
  planned: <CircleIcon />,
  in_progress: <CircleDotIcon />,
  review: <CircleDotIcon />,
  done: <CircleCheckIcon />,
};

function ChildRow({ task, onOpen }: { task: TaskSummary; onOpen: () => void }) {
  const attention = topAttention(task.attention);
  const threads = task.links.flatMap((l) => (l.kind === "t3_thread" && l.snapshot ? [l] : []));
  const threadStatus = useStatusLook(threads.find((thread) => isActiveThread(thread.snapshot)));
  return (
    <OneRow
      icon={attention ? <AttentionIcon severity={attention.severity} className="size-4" /> : STATUS_ICON[task.status]}
      className={cn(task.archivedAt && "opacity-60")}
      title={attention?.message}
      target={{ onClick: onOpen }}
      name={
        <span className="block truncate">
          <span className="pe-1.5 text-muted-foreground tabular-nums">{taskLabel(task)}</span>
          {task.title}
        </span>
      }
      detail={
        attention?.message ??
        task.currentStep?.title ??
        (task.progress.total > 0 ? null : task.resolution ? "Closed" : "No plan yet")
      }
      detailTone={attention ? attention.severity : "muted"}
      end={
        <>
          {threadStatus ? (
            <StateWord mark={<StatusMark look={threadStatus} />} tone="text-muted-foreground">
              {threadStatus.label}
            </StateWord>
          ) : null}
          {task.progress.total > 0 ? (
            <>
              <span className="tabular-nums">
                {task.progress.done}/{task.progress.total}
              </span>
              <TaskSegments steps={task.stepStatuses} done={task.progress.done} total={task.progress.total} />
            </>
          ) : null}
        </>
      }
    />
  );
}
