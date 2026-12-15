import { movedFromLine, movedFromText, taskLabel } from "@repo/contracts";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Machine, Project, TaskSummary } from "@repo/contracts";
import { ArchiveIcon, ClockIcon, LockIcon, StarIcon } from "lucide-react";
import { memo, useCallback, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { SailBadge } from "~/components/sail/SailBadge";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useReadOnly } from "~/state/connection";
import { useUpdateTask } from "~/state/mutations";
import { useBoardPick } from "~/state/ui";
import { importPendingLabel } from "~/components/task/import.logic";
import { dueDateLabel, dueStateClassName, dueStateOf, dueStateText } from "~/components/task/dueDate.logic";
import { resolutionLabel } from "~/components/task/resolution.logic";
import { OnEpicBranchChip } from "~/components/task/EpicDelivery";
import { MachineNeedLine, MachineNumber } from "~/components/task/RunOn";
import { intentBadge, placementOf, type Placement } from "~/components/task/runOn.logic";
import { useFleet } from "~/state/fleet";
import { Spinner } from "~/components/ui/spinner";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { AttentionIcon } from "./attention";
import { attentionLabel, PRIORITY_ROW_ID, ticketKeys, topAttention } from "./board.logic";
import { useBoardContext } from "./BoardContext";
import { isPickClick, isWindowPress } from "./boardSelection.logic";
import { CardContextMenu } from "./CardContextMenu";
import { blockedLabel } from "./dependencies.logic";
import { CardLinks, chipClassName, hasCardLinks, linkHandlers, PrStatusChip } from "./CardLinks";
import { cardLinks } from "./cardLinks.logic";
import { canStartT3Thread, showHandoffActions } from "~/components/handoff/handoff.logic";
import { HandoffMenu } from "~/components/handoff/HandoffActions";
import { LabelChip } from "~/components/labels/LabelChip";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { ReviewBadge } from "~/components/review/ReviewBadge";
import { useInCloud, usePrefetchTaskDetail } from "~/state/queries";
import type { DragData } from "./dnd.logic";
import { TaskProgressLine } from "./TaskProgress";

const NO_MACHINES: Machine[] = [];

/** Card surface: settings-group card with sidebar-row selection; attention adds a tinted ring. */
export function taskCardClassName(task: TaskSummary, selected: boolean) {
  const attention = topAttention(task.attention);
  return cn(
    "relative w-full cursor-pointer select-none rounded-xl border border-border/60 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    selected ? "bg-sidebar-row-selected ring-1 ring-ring/40" : "bg-card/40 hover:bg-accent/40",
    !selected && attention && (attention.severity === "error" ? "ring-1 ring-error/40" : "ring-1 ring-warning/40"),
    task.archivedAt && "opacity-60",
  );
}

/** The card's lines. Memoized on the task object, which the board reducer keeps stable. */
export const TaskCardContent = memo(function TaskCardContent({
  task,
  archivable = false,
  showProject = false,
  compact = false,
}: {
  task: TaskSummary;
  /** Shows the quick Archive button on Done cards and the priority star. Off for the drag overlay. */
  archivable?: boolean;
  /** Names the card's project: in the priority lane, where cards of every project mix. */
  showProject?: boolean;
  /** One line: the pinned priority lane draws its cards like this while it is stuck under the column header. */
  compact?: boolean;
}) {
  const attention = topAttention(task.attention);
  const blocked = blockedLabel(task);
  const fetching = importPendingLabel(task);
  const ticketKey = ticketKeys(task)[0];
  const { t3, settings, projects } = useBoardContext();
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const project = showProject ? projects.find((p) => p.id === task.projectId) : undefined;
  const handoff = showHandoffActions(task);
  const startT3 =
    handoff &&
    canStartT3Thread(
      task,
      projects.find((p) => p.id === task.projectId),
      t3,
      settings,
    );
  const placement = placementOf(
    task,
    projects.find((p) => p.id === task.projectId),
    machines,
    useInCloud(),
  );
  // An archive, delete or move waiting for the machine that holds the task: the card stays until it's back.
  const waitingBadge = intentBadge(task);
  if (compact)
    return (
      <CompactCardLine task={task} project={project} blocked={blocked} attention={attention} placement={placement} />
    );
  return (
    <div className="flex flex-col gap-1 px-2.5 py-2">
      <div className="flex h-5 min-w-0 items-center gap-1.5 text-xs">
        <MachineNumber task={task} placement={placement} />
        {ticketKey ? (
          <Badge variant="outline" size="sm">
            {ticketKey}
          </Badge>
        ) : null}
        {project ? (
          <span
            title={project.title}
            className="flex min-w-0 max-w-28 shrink items-center gap-1 rounded-md border border-border/60 px-1 text-2xs text-muted-foreground"
          >
            <ProjectFavicon title={project.title} icon={project.icon} className="size-3 shrink-0" />
            <span className="truncate">{project.title}</span>
          </span>
        ) : null}
        {task.manual ? (
          <Badge
            variant="outline"
            size="sm"
            title="Manual task: a to-do for a person, which agents and Sail leave alone"
          >
            Manual
          </Badge>
        ) : null}
        <ResolutionChip task={task} />
        <OnEpicBranchChip task={task} />
        {task.review && !task.resolution ? <ReviewBadge summary={task.review} /> : null}
        <SailBadge task={task} />
        {task.movedFrom ? (
          <Badge variant="outline" size="sm" title={movedFromLine(task.movedFrom)} className="shrink truncate">
            {movedFromText(task.movedFrom)}
          </Badge>
        ) : null}
        {task.archivedAt ? (
          <Badge variant="secondary" size="sm">
            {task.movedTo ? `Moved to ${task.movedTo.machine} #${task.movedTo.number}` : "Archived"}
          </Badge>
        ) : null}
        {waitingBadge ? (
          <Badge variant="warning" size="sm" title={waitingBadge.title}>
            <ClockIcon aria-hidden />
            {waitingBadge.label}
          </Badge>
        ) : null}
        {fetching ? (
          <span className="flex min-w-0 shrink-0 items-center gap-1 text-muted-foreground">
            <Spinner size="xs" />
            {fetching}
          </span>
        ) : null}
        {blocked ? (
          <span title={blocked} className="flex shrink-0 text-muted-foreground">
            <LockIcon aria-hidden className="size-3.5" />
            <span className="sr-only">{blocked}</span>
          </span>
        ) : null}
        {attention ? (
          <span title={attention.message} className="flex shrink-0">
            <AttentionIcon severity={attention.severity} />
            <span className="sr-only">{attentionLabel(attention)}</span>
          </span>
        ) : null}
        {task.dueDate && task.status !== "done" ? <DueChip dueDate={task.dueDate} /> : null}
        <span
          className="ml-auto shrink-0 tabular-nums text-secondary-label"
          title={new Date(task.updatedAt).toLocaleString()}
        >
          {formatElapsedDurationLabel(task.updatedAt)}
        </span>
        {archivable && task.kind !== "epic" && !task.archivedAt ? <PriorityButton task={task} /> : null}
        {archivable && task.status === "done" && !task.archivedAt && !waitingBadge ? (
          <ArchiveButton task={task} />
        ) : null}
      </div>
      <p className="line-clamp-2 min-h-[2lh] text-sm font-medium text-foreground/90 [overflow-wrap:anywhere]">
        {task.title}
      </p>
      {task.labels.length ? <CardLabels labels={task.labels} /> : null}
      <MachineNeedLine task={task} />
      <TaskProgressLine task={task} />
      {hasCardLinks(task.links) || handoff ? (
        <div className="flex min-w-0 items-center gap-1">
          <CardLinks task={task} />
          {handoff ? (
            <div className="ms-auto flex shrink-0 items-center gap-0.5">
              <EditingControls>
                <HandoffMenu task={task} variant="card" canStartT3={startT3} />
              </EditingControls>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/** A card on one line: number, project, title and the cues that matter at a glance (a PR, blocked, needs attention). */
function CompactCardLine({
  task,
  project,
  blocked,
  attention,
  placement,
}: {
  task: TaskSummary;
  project: Project | undefined;
  blocked: string | null;
  attention: ReturnType<typeof topAttention>;
  placement: Placement;
}) {
  const pr = cardLinks(task.links).find((link) => link.kind === "pr");
  return (
    <div className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs">
      <MachineNumber task={task} placement={placement} />
      {project ? (
        <span title={project.title} className="flex shrink-0 items-center">
          <ProjectFavicon title={project.title} icon={project.icon} className="size-3.5" />
          <span className="sr-only">{project.title}</span>
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">{task.title}</span>
      <SailBadge task={task} />
      {pr ? <PrStatusChip link={pr} /> : null}
      {blocked ? (
        <span title={blocked} className="flex shrink-0 text-muted-foreground">
          <LockIcon aria-hidden className="size-3.5" />
          <span className="sr-only">{blocked}</span>
        </span>
      ) : null}
      {attention ? (
        <span title={attention.message} className="flex shrink-0">
          <AttentionIcon severity={attention.severity} />
          <span className="sr-only">{attentionLabel(attention)}</span>
        </span>
      ) : null}
    </div>
  );
}

/** The due date, only when one is set: muted until it is due today (amber) or overdue (red). Never on Done cards. */
function DueChip({ dueDate }: { dueDate: string }) {
  const state = dueStateOf(dueDate);
  return (
    <span
      title={`${dueStateText(state)}: ${dueDate}`}
      className={cn("shrink-0 tabular-nums text-2xs", dueStateClassName(state), state !== "later" && "font-medium")}
    >
      <span className="sr-only">{dueStateText(state)} </span>
      {dueDateLabel(dueDate)}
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
  const { mutate: updateTask, isPending } = useUpdateTask();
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
            disabled={isPending || readOnly}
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
  const { mutate: updateTask, isPending } = useUpdateTask();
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
            disabled={isPending || readOnly}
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
function ResolutionChip({ task }: { task: TaskSummary }) {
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
 * A draggable card in a board cell. Click or Enter opens the detail panel; Space picks it up. Ctrl/⌘-click picks it
 * to act on several at once (see boardSelection.logic) instead.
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

  const open = (click?: { altKey: boolean; detail: number }) => {
    if (suppressClickRef.current) return;
    useBoardPick.getState().clearPicked();
    openTask(task.id, click);
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!isPickClick(event)) return open(event);
    event.preventDefault();
    useBoardPick.getState().togglePicked(task.id);
  };

  return (
    <CardContextMenu task={task}>
      <div
        ref={ref}
        style={{ transform: CSS.Translate.toString(transform), transition }}
        {...attributes}
        {...listeners}
        // A Ctrl/⌘-press picks the card and an Alt-press opens its window, so neither starts a drag.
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
        aria-label={`${taskLabel(task)} ${task.title}${picked ? " (picked)" : ""}`}
        aria-current={selected || undefined}
        data-task-card={task.id}
        className={cn(
          taskCardClassName(task, selected),
          "group/card",
          // !important beats dnd-kit's inline transition, which slides cards aside while sorting.
          compact ? "[contain-intrinsic-size:auto_28px]" : "[contain-intrinsic-size:auto_84px]",
          "[content-visibility:auto] motion-reduce:transition-none!",
          isDragging && "opacity-40",
          // Inside the card: content-visibility clips anything drawn outside it.
          picked && "bg-primary/8 ring-2 ring-primary/70 ring-inset",
        )}
        onClick={onClick}
        // A double-click would select the card's text.
        onMouseDown={(event) => {
          if (isWindowPress(event)) event.preventDefault();
        }}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          listeners?.onKeyDown?.(event);
          if (event.defaultPrevented || event.key !== "Enter" || event.target !== event.currentTarget) return;
          event.preventDefault();
          open();
        }}
      >
        <TaskCardContent task={task} archivable showProject={rowId === PRIORITY_ROW_ID} compact={compact} />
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
