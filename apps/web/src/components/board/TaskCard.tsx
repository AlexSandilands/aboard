import { taskLabel } from "@repo/contracts";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Project, TaskSummary } from "@repo/contracts";
import { ArchiveIcon, ImageIcon, LockIcon, StarIcon } from "lucide-react";
import { memo, useCallback, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { SailBadge } from "~/components/sail/SailBadge";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useToday } from "~/hooks/useClock";
import { useReadOnly } from "~/state/connection";
import { useUpdateTask } from "~/state/mutations";
import { useAppearance, useBoardPick, useCardLayout } from "~/state/ui";
import { importPendingLabel } from "~/components/task/import.logic";
import { dueDateLabel, dueStateClassName, dueStateOf, dueStateText } from "~/components/task/dueDate.logic";
import { resolutionLabel } from "~/components/task/resolution.logic";
import { OnBranchChip } from "~/components/task/EpicDelivery";
import { MachineNeedLine, MachineNumber, MovingLine, useMachineLineShows } from "~/components/task/RunOn";
import { placementOf } from "~/components/task/runOn.logic";
import { useFleetSelect } from "~/state/fleet";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { AttentionIcon } from "./attention";
import { attentionLabel, PRIORITY_ROW_ID, screenshotsLabel, ticketKeys, topAttention } from "./board.logic";
import { useBoardContext } from "./BoardContext";
import { isPickClick, isWindowPress } from "./boardSelection.logic";
import { CardContextMenu } from "./CardContextMenu";
import { blockedLabel } from "./dependencies.logic";
import { Elapsed } from "./Elapsed";
import { CardAutomation } from "./CardAutomation";
import { showsCardAutomation } from "./cardAutomation.logic";
import { compactShrink, isOff } from "./cardLayout.logic";
import { CardRun } from "./CardRun";
import { CardLines, type CardPartNodes } from "./CardLines";
import { pickOnClick } from "./pickPress";
import { PICKED_CARD, PICKED_OPEN_CARD, PickMark } from "./PickBox";
import { CardActivity, CardPrActions, CardPrs, chipClassName, linkHandlers, PrStatusChip } from "./CardLinks";
import { activityLinks, prsWithAction } from "./cardLinks.logic";
import { WorkingMark } from "~/components/sessions/WorkingTile";
import { useStatusLook } from "~/components/sessions/useStatusLook";
import { canStartT3Thread, showHandoffActions } from "~/components/handoff/handoff.logic";
import { DescriptionExcerpt } from "~/components/filter/DescriptionExcerpt";
import { HandoffMenu } from "~/components/handoff/HandoffActions";
import { LabelChip } from "~/components/labels/LabelChip";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { ReviewBadge } from "~/components/review/ReviewBadge";
import { useFollowupCodeBranch, usePrefetchTaskDetail, useTaskHasRun } from "~/state/queries";
import type { DragData } from "./dnd.logic";
import { keptParts, workingMark } from "./agentWorking.logic";
import { useAgentWorking, useAtWork } from "./useAgentWorking";
import { hasProgressLine, TaskProgressLine } from "./TaskProgress";

export const cardSurfaceClassName = "relative w-full select-none rounded-xl border border-border/60 text-left";

/** Card surface: settings-group card with sidebar-row selection. Only a selected or picked card has an outline. */
function taskCardClassName(task: TaskSummary, selected: boolean) {
  return cn(
    cardSurfaceClassName,
    "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    selected ? "bg-sidebar-row-selected ring-1 ring-ring/40" : "bg-card-faint-40 hover:bg-accent/40",
    task.archivedAt && "dim-60",
  );
}

interface TaskCardContentProps {
  task: TaskSummary;
  /** Shows the quick Archive button on Done cards, the priority star and the Sail icon. Off for the drag overlay. */
  archivable?: boolean;
  /** Names the card's project: in the priority lane, where cards of every project mix. */
  showProject?: boolean;
  /** One line: the pinned priority lane draws its cards like this while it is stuck under the column header. */
  compact?: boolean;
}

/** The card's lines. Memoized on the task object, which the board reducer keeps stable. */
export const TaskCardContent = memo(function TaskCardContent({ compact = false, ...props }: TaskCardContentProps) {
  return compact ? <CompactCardLine {...props} /> : <TaskCardLines {...props} />;
});

/** What the card says of its task that isn't on it: its project, and the machine it runs on. */
function useCardPlace(task: TaskSummary, showProject: boolean) {
  const { projects } = useBoardContext();
  const project = projects.find((p) => p.id === task.projectId);
  const placement = useFleetSelect((machines) => placementOf(task, project, machines));
  return { project, named: showProject ? project : undefined, placement };
}

/** Each part of the card, on the line the user's layout puts it (cardLayout.logic). */
function TaskCardLines({ task, archivable = false, showProject = false }: Omit<TaskCardContentProps, "compact">) {
  const { t3, settings } = useBoardContext();
  const layout = useCardLayout((s) => s.layout);
  const showMerge = useAppearance((s) => s.mergeOnCards);
  const { project, named, placement } = useCardPlace(task, showProject);
  // These parts find out for themselves whether they show, and the line has to know before it draws them.
  const sail = useTaskHasRun(task.id);
  const onBranch = useFollowupCodeBranch(task) !== null;
  const onMachine = useMachineLineShows(task, !isOff(layout, "machine"));

  const attention = topAttention(task.attention);
  const blocked = blockedLabel(task);
  const fetching = importPendingLabel(task);
  const ticketKey = ticketKeys(task)[0];
  const prs = isOff(layout, "prs") ? prsWithAction(task, showMerge) : task.links.filter((link) => link.kind === "pr");
  const activity = activityLinks(task.links)[0];
  const archived = task.movedTo ? `Moved to ${task.movedTo.machine} #${task.movedTo.number}` : "Archived";
  const button = archivable && !task.archivedAt;
  const badgeLook = useStatusLook(isOff(layout, "thread") ? null : activity);
  const atWork = useAtWork(task);
  const mark = workingMark(atWork, badgeLook, isOff(layout, "sail"));

  const parts: CardPartNodes = {
    number: (
      <span className="flex items-center gap-1.5">
        <MachineNumber task={task} placement={placement} />
        {mark ? <WorkingMark by={mark} /> : null}
      </span>
    ),
    ticket: ticketKey && (
      <Badge variant="outline" size="sm">
        {ticketKey}
      </Badge>
    ),
    project: named && <ProjectChip project={named} />,
    manual: task.manual && (
      <Badge variant="outline" size="sm" title="Manual task: a to-do for a person, which agents and Sail leave alone">
        Manual
      </Badge>
    ),
    resolution: resolutionLabel(task) && <ResolutionChip task={task} />,
    branch: onBranch && <OnBranchChip task={task} />,
    review: task.review && !task.resolution && <ReviewBadge summary={task.review} />,
    sail: sail && <SailBadge task={task} working={atWork.sail} />,
    archived: task.archivedAt && (
      <Badge variant="secondary" size="sm" className="min-w-0 shrink" title={archived}>
        <span className="truncate">{archived}</span>
      </Badge>
    ),
    import: fetching && (
      <span title={fetching} className="flex min-w-0 items-center gap-1 text-muted-foreground">
        <Spinner size="xs" className="shrink-0" />
        <span className="truncate">{fetching}</span>
      </span>
    ),
    screenshots: screenshotsLabel(task) && <ScreenshotsMark task={task} />,
    blocked: blocked && <BlockedMark label={blocked} />,
    attention: attention && <AttentionMark attention={attention} />,
    due: task.dueDate && task.status !== "done" && <DueChip dueDate={task.dueDate} />,
    time: (
      <span className="shrink-0 tabular-nums text-secondary-label" title={new Date(task.updatedAt).toLocaleString()}>
        <Elapsed since={task.updatedAt} />
      </span>
    ),
    star: button && task.kind !== "epic" && <PriorityButton task={task} />,
    archive: button && task.status === "done" && <ArchiveButton task={task} />,
    labels: task.labels.length > 0 && <CardLabels labels={task.labels} />,
    machine: onMachine && (
      <div className="flex min-w-0 flex-col gap-1">
        <MachineNeedLine task={task} />
        <MovingLine task={task} />
      </div>
    ),
    progress: hasProgressLine(task) && <TaskProgressLine task={task} />,
    prs:
      prs.length > 0 &&
      (isOff(layout, "prs") ? <CardPrActions task={task} links={prs} /> : <CardPrs task={task} links={prs} />),
    thread: activity && <CardActivity task={task} link={activity} />,
    automation: button && showsCardAutomation(task) && <CardAutomation task={task} />,
    handoff: showHandoffActions(task) && (
      <EditingControls>
        <HandoffMenu task={task} variant="card" canStartT3={canStartT3Thread(task, project, t3, settings)} />
      </EditingControls>
    ),
  };
  return (
    <CardLines
      layout={layout}
      title={task.title}
      parts={parts}
      kept={keptParts(atWork, badgeLook)}
      note={<DescriptionExcerpt taskId={task.id} className="line-clamp-2 [overflow-wrap:anywhere]" />}
    />
  );
}

/**
 * A card on one line: number, project, title and the cues that matter at a glance (a PR, blocked, needs attention). A full line
 * leaves cues off whole, as on a full card (`compactShrink`), so the title keeps some of its text.
 */
function CompactCardLine({ task, showProject = false }: Omit<TaskCardContentProps, "compact">) {
  const { named: project, placement } = useCardPlace(task, showProject);
  const attention = topAttention(task.attention);
  const blocked = blockedLabel(task);
  const pr = task.links.find((link) => link.kind === "pr");
  const atWork = useAtWork(task);
  return (
    <div className="card-line h-7 px-2 text-xs">
      <MachineNumber task={task} placement={placement} />
      {atWork.link ? <WorkingMark by={atWork.link} /> : null}
      {project ? (
        <CardRun style={{ flexShrink: compactShrink("project") }}>
          <span title={project.title}>
            <ProjectFavicon title={project.title} icon={project.icon} className="size-3.5" />
            <span className="sr-only">{project.title}</span>
          </span>
        </CardRun>
      ) : null}
      <span
        className="min-w-0 grow basis-14 truncate font-medium text-foreground/90"
        style={{ flexShrink: compactShrink("title") }}
      >
        {task.title}
      </span>
      <SailBadge task={task} working={atWork.sail} wordShrink={compactShrink("sailWord")} />
      {pr ? (
        <CardRun style={{ flexShrink: compactShrink("pr") }}>
          <span>
            <PrStatusChip link={pr} />
          </span>
        </CardRun>
      ) : null}
      {screenshotsLabel(task) ? (
        <CardRun style={{ flexShrink: compactShrink("screenshots") }}>
          <span>
            <ScreenshotsMark task={task} />
          </span>
        </CardRun>
      ) : null}
      {blocked ? (
        <CardRun style={{ flexShrink: compactShrink("blocked") }}>
          <span>
            <BlockedMark label={blocked} />
          </span>
        </CardRun>
      ) : null}
      {attention ? <AttentionMark attention={attention} /> : null}
    </div>
  );
}

function ProjectChip({ project }: { project: Project }) {
  return (
    <span
      title={project.title}
      className="flex min-w-0 max-w-28 shrink items-center gap-1 rounded-md border border-border/60 px-1 text-2xs text-muted-foreground"
    >
      <ProjectFavicon title={project.title} icon={project.icon} className="size-3 shrink-0" />
      <span className="truncate">{project.title}</span>
    </span>
  );
}

function BlockedMark({ label }: { label: string }) {
  return (
    <span title={label} className="flex shrink-0 text-muted-foreground">
      <LockIcon aria-hidden className="size-3.5" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function AttentionMark({ attention }: { attention: NonNullable<ReturnType<typeof topAttention>> }) {
  return (
    <span title={attention.message} className="flex shrink-0">
      <AttentionIcon severity={attention.severity} />
      <span className="sr-only">{attentionLabel(attention)}</span>
    </span>
  );
}

/** In Review, how many screenshots the change came with: they are in the task's Screenshots section. */
function ScreenshotsMark({ task }: { task: TaskSummary }) {
  const label = screenshotsLabel(task);
  if (!label) return null;
  return (
    <span title={label} className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
      <ImageIcon aria-hidden className="size-3.5" />
      <span aria-hidden>{task.screenshots}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** The due date, only when one is set: muted until it is due today (amber) or overdue (red). Never on Done cards. */
export function DueChip({ dueDate }: { dueDate: string }) {
  const today = useToday();
  const state = dueStateOf(dueDate, today);
  return (
    <span
      title={`${dueStateText(state)}: ${dueDate}`}
      className={cn("shrink-0 tabular-nums text-2xs", dueStateClassName(state), state !== "later" && "font-medium")}
    >
      <span className="sr-only">{dueStateText(state)} </span>
      {dueDateLabel(dueDate, today)}
    </span>
  );
}

/** Cards show this many labels; the rest collapse into "+N". */
const CARD_LABEL_LIMIT = 3;

function CardLabels({ labels }: { labels: ReadonlyArray<string> }) {
  const { labelColors } = useBoardContext();
  const shown = labels.slice(0, CARD_LABEL_LIMIT);
  const hidden = labels.slice(CARD_LABEL_LIMIT);
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-hidden" aria-label={`Labels: ${labels.join(", ")}`}>
      {shown.map((label) => (
        <LabelChip key={label} label={label} colors={labelColors} className="max-w-28" />
      ))}
      {hidden.length ? (
        <span className="shrink-0 text-2xs text-muted-foreground" title={hidden.join(", ")}>
          +{hidden.length}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The priority star: filled on a priority card, and on hover or focus a way to set it on any card. Must not open the
 * panel or start a drag, like the card's links.
 */
function PriorityButton({ task }: { task: TaskSummary }) {
  const { mutate: updateTask } = useUpdateTask();
  const readOnly = useReadOnly();
  const label = task.priority ? `Remove priority from ${taskLabel(task)}` : `Mark ${taskLabel(task)} as priority`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(
              "-my-1 size-6 shrink-0",
              task.priority
                ? "text-warning"
                : "text-muted-foreground opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100 disabled:opacity-0",
            )}
            aria-label={label}
            aria-pressed={task.priority}
            disabled={readOnly}
            {...linkHandlers}
            onClick={(event) => {
              event.stopPropagation();
              updateTask({ id: task.id, priority: !task.priority });
            }}
          />
        }
      >
        <StarIcon className={cn(task.priority && "fill-current")} />
      </TooltipTrigger>
      <TooltipPopup>{task.priority ? "Remove priority" : "Mark as priority"}</TooltipPopup>
    </Tooltip>
  );
}

/** Quick archive for Done cards. Must not open the panel or start a drag, like the card's links. */
export function ArchiveButton({ task }: { task: TaskSummary }) {
  const { mutate: updateTask } = useUpdateTask();
  const readOnly = useReadOnly();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="-my-1 -me-1 size-6 shrink-0"
            aria-label={`Archive ${taskLabel(task)}`}
            disabled={readOnly}
            {...linkHandlers}
            onClick={(event) => {
              event.stopPropagation();
              updateTask({ id: task.id, archived: true });
            }}
          />
        }
      >
        <ArchiveIcon />
      </TooltipTrigger>
      <TooltipPopup>Archive</TooltipPopup>
    </Tooltip>
  );
}

/** Muted "Done by #4" / "Duplicate of #4" / "Won't do" on closed cards; the number opens the delivering task. */
export function ResolutionChip({ task }: { task: TaskSummary }) {
  const { revealTask } = useBoardContext();
  const label = resolutionLabel(task);
  if (!label) return null;
  const by = task.resolvedBy;
  if (!by) return <span className="min-w-0 truncate text-muted-foreground">{label}</span>;
  return (
    <button
      type="button"
      title={`${taskLabel(by)} ${by.title}`}
      aria-label={`${label}: open ${taskLabel(by)} ${by.title}`}
      className={cn(chipClassName, "font-normal")}
      {...linkHandlers}
      onClick={(event) => {
        event.stopPropagation();
        revealTask(by.id);
      }}
    >
      <span className="truncate">{label}</span>
    </button>
  );
}

/**
 * A draggable card in a board cell. Click or Enter opens the detail panel; Space picks it up. With Ctrl/⌘ or
 * Shift a click picks cards to act on together instead (see boardSelection.logic), and so does Ctrl/⌘+Enter.
 */
export const SortableTaskCard = memo(function SortableTaskCard({
  task,
  rowId,
  selected,
  compact = false,
}: {
  task: TaskSummary;
  /** The row the card shows in (see Row in board.logic). */
  rowId: string;
  selected: boolean;
  /** Draws the card on one line (see TaskCardContent). */
  compact?: boolean;
}) {
  const { openTask, suppressClickRef } = useBoardContext();
  const readOnly = useReadOnly();
  const prefetchDetail = usePrefetchTaskDetail();
  const data: DragData = { type: "task", rowId, status: task.status };
  // Archived cards (Show archived) open in the panel but can't be dragged; unarchive first.
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    data,
    disabled: !!task.archivedAt || readOnly,
  });
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      nodeRef.current = node;
      setNodeRef(node);
    },
    [setNodeRef],
  );
  const picked = useBoardPick((s) => s.picked.includes(task.id));
  const working = useAgentWorking([task]);

  const open = (click?: { altKey: boolean; detail: number }) => {
    useBoardPick.getState().clearPicked();
    openTask(task.id, click);
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current && !pickOnClick(event, task.id)) open(event);
  };

  return (
    <CardContextMenu task={task}>
      <div
        ref={ref}
        style={{ transform: CSS.Translate.toString(transform), transition }}
        {...attributes}
        {...listeners}
        // A Ctrl/⌘- or Shift-press picks and an Alt-press opens its window, so neither starts a drag.
        onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
          if (isPickClick(event) || event.altKey) return;
          listeners?.onPointerDown?.(event);
          prefetchDetail(task.id);
        }}
        // Restates dnd-kit's defaults so the card's semantics are visible statically.
        role="button"
        tabIndex={0}
        // A card that can't be dragged still opens.
        aria-disabled={undefined}
        aria-label={`${taskLabel(task)} ${task.title}${working ? ", agent working" : ""}${picked ? " (picked)" : ""}`}
        aria-current={selected || undefined}
        data-task-card={task.id}
        data-pickable
        data-project-id={task.projectId}
        className={cn(
          taskCardClassName(task, selected),
          "group/card",
          // !important beats dnd-kit's inline transition, which slides cards aside while sorting.
          compact ? "[contain-intrinsic-size:auto_28px]" : "[contain-intrinsic-size:auto_84px]",
          "[content-visibility:auto] motion-reduce:transition-none!",
          isDragging && "opacity-40",
          picked && (selected ? PICKED_OPEN_CARD : PICKED_CARD),
          // The tick's corner: the first line gives way to it.
          picked && (compact ? "[&>div]:pe-7" : "[&>div>:first-child]:pe-5"),
        )}
        onClick={onClick}
        // A double-click would select the card's text, and Shift+click all of it up to here.
        onMouseDown={(event) => {
          if (isWindowPress(event) || event.shiftKey) event.preventDefault();
        }}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          listeners?.onKeyDown?.(event);
          if (event.defaultPrevented || event.key !== "Enter" || event.target !== event.currentTarget) return;
          event.preventDefault();
          if (event.ctrlKey || event.metaKey) useBoardPick.getState().togglePicked(task.id);
          else if (!suppressClickRef.current) open();
        }}
      >
        <TaskCardContent task={task} archivable showProject={rowId === PRIORITY_ROW_ID} compact={compact} />
        {picked ? <PickMark share="all" className={cn("absolute end-2", compact ? "top-1.5" : "top-2.5")} /> : null}
      </div>
    </CardContextMenu>
  );
});

/**
 * What the DragOverlay renders while a card is lifted: it rises (scale and shadow) on pickup and
 * settles back while the drop animation lands it (`is-dropping`, see cardMotion).
 */
export function TaskCardOverlay({
  task,
  showProject = false,
  compact = false,
}: {
  task: TaskSummary;
  showProject?: boolean;
  /** The card was lifted from the stuck priority lane, where it is one line. */
  compact?: boolean;
}) {
  // dnd-kit measures the overlay's first child to aim the drop, so the lift scale sits one level
  // deeper where it can't skew the landing spot.
  return (
    <div data-card-overlay>
      <div
        className={cn(
          taskCardClassName(task, false),
          "scale-[1.03] cursor-grabbing bg-card shadow-xl transition-[scale,box-shadow] duration-200 ease-out motion-safe:animate-card-lift motion-reduce:transition-none",
          "in-[.is-dropping]:scale-100 in-[.is-dropping]:shadow-sm",
        )}
      >
        <TaskCardContent task={task} showProject={showProject} compact={compact} />
      </div>
    </div>
  );
}
