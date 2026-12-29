import { STATUS_LABELS, taskLabel, type Machine, type TaskSummary } from "@repo/contracts";
import { memo, type KeyboardEvent } from "react";
import { useBoardContext } from "~/components/board/BoardContext";
import { CardContextMenu } from "~/components/board/CardContextMenu";
import { cardLinks } from "~/components/board/cardLinks.logic";
import { PrStatusChip } from "~/components/board/CardLinks";
import { PICKED_OPEN_ROW, PICKED_ROW, PickBox } from "~/components/board/PickBox";
import { shownAround } from "~/components/board/pickPress";
import { DueChip, ResolutionChip } from "~/components/board/TaskCard";
import { Elapsed } from "~/components/board/Elapsed";
import { TaskSegments } from "~/components/board/TaskProgress";
import { canStartT3Thread, showHandoffActions } from "~/components/handoff/handoff.logic";
import { HandoffMenu } from "~/components/handoff/HandoffActions";
import { LabelChip } from "~/components/labels/LabelChip";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { importPendingLabel } from "~/components/task/import.logic";
import { MachineNumber } from "~/components/task/RunOn";
import { placementOf } from "~/components/task/runOn.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useFleet } from "~/state/fleet";
import { useBoardPick } from "~/state/ui";
import { shownStep } from "./list.logic";
import { MoveMenu } from "./MoveMenu";
import { StatusMark } from "./StatusMark";
import { Highlighted, NowMark, PriorityStar, useTaskNow } from "./TaskParts";
import { useTaskPress } from "./useTaskPress";

const NO_MACHINES: Machine[] = [];

/**
 * The table's columns: status, number, task, progress, now, labels, PR, updated, hand off. They follow the list's own
 * width, not the window's, as the open task's panel and the sidebar take from it: first the labels go, and beside an
 * open task only the first four are left, what Now says being icons after the title. On a small screen the progress goes
 * there too, and at last the number: the title is what tells the tasks apart.
 */
export const LIST_COLUMNS = cn(
  "grid grid-cols-[50px_52px_minmax(0,1fr)_270px_150px_116px_84px_70px_44px] items-center",
  "@max-[1120px]/list:grid-cols-[50px_52px_minmax(0,1fr)_226px_150px_84px_70px_44px]",
  "@max-[960px]/list:grid-cols-[50px_52px_minmax(0,1fr)_170px_140px_80px_56px_40px]",
  "@max-[820px]/list:grid-cols-[50px_52px_minmax(0,1fr)_132px]",
  "@max-[440px]/list:grid-cols-[42px_52px_minmax(0,1fr)]",
  "@max-[260px]/list:grid-cols-[42px_minmax(0,1fr)]",
);
/** Cells that are only there while the table has its room. */
export const WIDE_CELL = "@max-[820px]/list:hidden";
export const LABELS_CELL = "@max-[1120px]/list:hidden";
export const PROGRESS_CELL = "@max-[440px]/list:hidden";
export const NUMBER_CELL = "@max-[260px]/list:hidden";
/** What stands in for them, only there while they are not. */
export const WIDE_HIDDEN = "hidden @max-[820px]/list:flex";
export const LABELS_HIDDEN = "hidden @max-[1120px]/list:flex";
export const PROGRESS_HIDDEN = "hidden @max-[440px]/list:flex";
export const NUMBER_HIDDEN = "hidden @max-[260px]/list:flex";

const LABEL_LIMIT = 2;

/**
 * Up and Down on a title go to the title of the row above or below, across the sections. With Shift they take the pick
 * along, which starts at this row.
 */
function stepThroughRows(event: KeyboardEvent<HTMLElement>) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
  const table = event.currentTarget.closest("[role=table]");
  if (!table) return;
  event.preventDefault();
  const titles = [...table.querySelectorAll<HTMLElement>("[data-row-title]")];
  const next = titles[titles.indexOf(event.currentTarget) + step];
  next?.focus();
  if (!event.shiftKey) return;
  const idOf = (title: HTMLElement) => title.closest<HTMLElement>("[data-task-card]")!.dataset.taskCard!;
  const from = idOf(event.currentTarget);
  useBoardPick.getState().pickRange(shownAround(event.currentTarget).ids, next ? idOf(next) : from, { from });
}

/** One task of a computer's list. Memoized on the task object, so an update draws only the row it is about. */
export const TaskRow = memo(function TaskRow({
  task,
  selected,
  compact,
  showProject,
  search,
}: {
  task: TaskSummary;
  selected: boolean;
  compact: boolean;
  /** Shows the project's icon: where tasks of several are mixed. */
  showProject: boolean;
  /** What is searched for, marked in the title. */
  search: string;
}) {
  const { projects, labelColors } = useBoardContext();
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const project = projects.find((p) => p.id === task.projectId);
  const picked = useBoardPick((s) => s.picked.includes(task.id));
  const now = useTaskNow(task);
  const press = useTaskPress(task.id);
  const fetching = importPendingLabel(task);
  const prs = cardLinks(task.links).filter((link) => link.kind === "pr");
  const step = shownStep(task);
  const { done, total } = task.progress;
  return (
    <CardContextMenu task={task}>
      <div
        role="row"
        data-task-card={task.id}
        data-pickable
        aria-current={selected || undefined}
        {...press}
        className={cn(
          LIST_COLUMNS,
          "group/row relative cursor-pointer border-b border-border/50 text-sm [content-visibility:auto]",
          compact ? "h-9 [contain-intrinsic-size:auto_36px]" : "h-11.5 [contain-intrinsic-size:auto_46px]",
          selected ? "bg-sidebar-row-selected" : "hover:bg-accent/40",
          task.archivedAt && "opacity-60",
          picked && (selected ? PICKED_OPEN_ROW : PICKED_ROW),
        )}
      >
        <div role="cell" className="relative flex h-full items-center justify-end pe-1.5">
          {/* The box takes the mark's place under the pointer, and in every row while something is picked. */}
          <span className="flex group-hover/row:opacity-0 group-data-picking/area:invisible">
            <MoveMenu
              task={task}
              trigger={
                <Button variant="ghost" size="icon-xs" className="disabled:opacity-100">
                  <StatusMark status={task.status} />
                </Button>
              }
            />
          </span>
          <PickBox
            share={picked ? "all" : "none"}
            label={`Pick ${taskLabel(task)}`}
            // The keyboard has Space on the title: a second stop in every row would be in its way.
            tabIndex={-1}
            onPick={(event) => {
              const pick = useBoardPick.getState();
              if (!event.shiftKey) return pick.togglePicked(task.id);
              const { ids, openId } = shownAround(event.currentTarget);
              pick.pickRange(ids, task.id, { from: openId, add: true });
            }}
            className="pointer-events-none absolute inset-0 justify-end pe-2.5 opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-data-picking/area:pointer-events-auto group-data-picking/area:opacity-100"
          />
          <span className="sr-only">{STATUS_LABELS[task.status]}</span>
        </div>
        <div role="cell" className={cn("flex min-w-0 text-xs", NUMBER_CELL)}>
          <MachineNumber task={task} placement={placementOf(task, project, machines)} />
        </div>
        <div role="cell" className="flex min-w-0 items-center gap-2 pe-4">
          {showProject && project ? (
            <span title={project.title} className="flex shrink-0">
              <ProjectFavicon title={project.title} icon={project.icon} className="size-4" />
              <span className="sr-only">{project.title}</span>
            </span>
          ) : null}
          <button
            type="button"
            data-row-title
            onKeyDown={stepThroughRows}
            title={task.title}
            className="min-w-0 cursor-pointer scroll-mt-20 scroll-mb-6 truncate rounded-sm text-start font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Highlighted text={task.title} search={search} />
            {picked ? <span className="sr-only"> (picked)</span> : null}
          </button>
          <PriorityStar task={task} />
          {task.manual ? (
            <Badge
              variant="outline"
              size="sm"
              title="Manual task: a to-do for a person, which agents and Sail leave alone"
            >
              Manual
            </Badge>
          ) : null}
          {task.archivedAt ? (
            <Badge variant="secondary" size="sm">
              {task.movedTo ? `Moved to ${task.movedTo.machine} #${task.movedTo.number}` : "Archived"}
            </Badge>
          ) : null}
          {fetching ? (
            <span title={fetching} className="flex shrink-0 text-muted-foreground">
              <Spinner size="xs" />
              <span className="sr-only">{fetching}</span>
            </span>
          ) : null}
          {now ? (
            <span className={cn(WIDE_HIDDEN, "shrink-0")}>
              <NowMark now={now} iconOnly />
            </span>
          ) : null}
        </div>
        <div
          role="cell"
          className={cn("flex min-w-0 items-center gap-2 pe-4 text-xs text-muted-foreground", PROGRESS_CELL)}
        >
          {total > 0 ? (
            <>
              <TaskSegments steps={task.stepStatuses} done={done} total={total} />
              <span className="shrink-0 tabular-nums">
                {done}/{total}
              </span>
              {step ? (
                <span
                  title={`${task.currentStep?.phaseTitle} › ${step}`}
                  className={cn("min-w-0 truncate text-secondary-label", WIDE_CELL)}
                >
                  {step}
                </span>
              ) : null}
            </>
          ) : null}
        </div>
        <div role="cell" className={cn("flex min-w-0 items-center gap-2 pe-3 text-xs", WIDE_CELL)}>
          {now ? <NowMark now={now} /> : null}
          {now?.kind !== "attention" && task.status === "done" ? (
            // As a button, for the task that resolved it, it has padding that would set it off from the column.
            <span className={cn("flex min-w-0", task.resolvedBy && "-ms-1")}>
              <ResolutionChip task={task} />
            </span>
          ) : null}
          {task.dueDate && task.status !== "done" ? <DueChip dueDate={task.dueDate} /> : null}
        </div>
        <div role="cell" className={cn("flex min-w-0 items-center gap-1 overflow-hidden pe-2", LABELS_CELL)}>
          {task.labels.slice(0, LABEL_LIMIT).map((label) => (
            <LabelChip key={label} label={label} colors={labelColors} className="min-w-0 shrink" />
          ))}
          {task.labels.length > LABEL_LIMIT ? (
            <span className="shrink-0 text-2xs text-muted-foreground" title={task.labels.slice(LABEL_LIMIT).join(", ")}>
              +{task.labels.length - LABEL_LIMIT}
            </span>
          ) : null}
        </div>
        <div role="cell" className={cn("-ms-1 flex min-w-0 items-center", WIDE_CELL)}>
          {prs[0] ? <PrStatusChip link={prs[0]} /> : null}
          {prs.length > 1 ? (
            <span className="text-2xs text-muted-foreground" title={`${prs.length} pull requests`}>
              +{prs.length - 1}
            </span>
          ) : null}
        </div>
        <div
          role="cell"
          title={new Date(task.updatedAt).toLocaleString()}
          className={cn("text-xs text-secondary-label tabular-nums", WIDE_CELL)}
        >
          <Elapsed since={task.updatedAt} />
        </div>
        <div role="cell" className={cn("flex", WIDE_CELL)}>
          <HandOff task={task} />
        </div>
      </div>
    </CardContextMenu>
  );
});

/** The hand-off menu a board's card has, at the end of the row. */
function HandOff({ task }: { task: TaskSummary }) {
  const { t3, settings, projects } = useBoardContext();
  if (!showHandoffActions(task)) return null;
  const project = projects.find((p) => p.id === task.projectId);
  return (
    <EditingControls>
      <HandoffMenu task={task} variant="card" canStartT3={canStartT3Thread(task, project, t3, settings)} />
    </EditingControls>
  );
}
