import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, type SortingStrategy } from "@dnd-kit/sortable";
import type { TaskStatus, TaskSummary } from "@repo/contracts";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, PlusIcon } from "lucide-react";
import { memo, useMemo } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Button } from "~/components/ui/button";
import { useBoardView, usePalette } from "~/state/ui";
import { cn } from "~/lib/utils";
import { COLUMN_PREVIEW_COUNT, visibleCellTasks } from "./board.logic";
import { isCellCollapsed } from "./columnCollapse.logic";
import { StripCell } from "./ColumnStrip";
import { stripAttention } from "./columnStrips.logic";
import { cellDroppableId, cellKey, type DragData } from "./dnd.logic";
import { EpicCard } from "./EpicCard";
import { SortableTaskCard } from "./TaskCard";
import { useIsStrip } from "./useColumnStrips";

// Done is newest-first whatever the drag, so its cards don't shuffle to make room.
const noSorting: SortingStrategy = () => null;

export type CellDropState = "valid" | "invalid" | null;

/**
 * One row × status cell (a project's loose cards or an epic band): a droppable column segment holding sortable cards.
 * While its column is a strip the cards stay mounted but aren't drawn: the panel opens and closes on a full board
 * without taking hundreds of cards down and putting them back.
 */
export const BoardCell = memo(function BoardCell({
  projectId,
  rowId,
  epicId,
  status,
  gridRow,
  tasks,
  epicChildren,
  toggleRow,
  selectedTaskId,
  draggingTaskId,
  dropState,
  compact = false,
}: {
  /** Where Add task puts a task; none in the priority lane, which has no project of its own. */
  projectId?: string;
  /** The project id for loose cards, the epic id in a band, "priority" in the priority lane. */
  rowId: string;
  /** Set in an epic band: Add task puts new tasks in the epic. */
  epicId?: string;
  status: TaskStatus;
  /** Grid row, for the loose cells under a lane's epic bands. */
  gridRow?: number;
  tasks: ReadonlyArray<TaskSummary>;
  /** The tasks inside each finished epic card among `tasks`, by epic id. */
  epicChildren?: Readonly<Record<string, ReadonlyArray<TaskSummary>>>;
  /** Some cell in this lane has a collapse toggle; the others keep a spacer so cards stay aligned. */
  toggleRow: boolean;
  selectedTaskId: string | null;
  /** The card being dragged, when it belongs to this lane; a collapsed cell keeps it in view. */
  draggingTaskId: string | null;
  dropState: CellDropState;
  /** Draws the cards on one line: the pinned priority lane, while it is stuck under the column header. */
  compact?: boolean;
}) {
  const data: DragData = { type: "cell", rowId, status };
  const { setNodeRef } = useDroppable({ id: cellDroppableId(rowId, status), data });
  const collapsed = useBoardView((s) => isCellCollapsed(s, rowId, status));
  const toggleCellCollapsed = useBoardView((s) => s.toggleCellCollapsed);
  // A selected task inside a finished epic card keeps that card in view.
  const selectedEpicId = useMemo(
    () =>
      selectedTaskId && epicChildren
        ? (Object.keys(epicChildren).find((id) => epicChildren[id]!.some((t) => t.id === selectedTaskId)) ?? null)
        : null,
    [epicChildren, selectedTaskId],
  );
  const { visible, hiddenCount } = useMemo(
    () => visibleCellTasks(tasks, collapsed, [selectedTaskId, draggingTaskId, selectedEpicId]),
    [tasks, collapsed, selectedTaskId, draggingTaskId, selectedEpicId],
  );
  // Epic cards aren't draggable (an epic has no status of its own), so they take no part in sorting.
  const ids = useMemo(() => visible.filter((task) => task.kind !== "epic").map((task) => task.id), [visible]);

  const strip = useIsStrip(status);
  const cards = useMemo(
    () => (
      <SortableContext
        id={cellKey(rowId, status)}
        items={ids}
        strategy={status === "done" ? noSorting : verticalListSortingStrategy}
      >
        {visible.map((task) =>
          task.kind === "epic" ? (
            <EpicCard key={task.id} epic={task} tasks={epicChildren?.[task.id] ?? []} selectedTaskId={selectedTaskId} />
          ) : (
            <SortableTaskCard
              key={task.id}
              task={task}
              rowId={rowId}
              selected={task.id === selectedTaskId}
              compact={compact}
            />
          ),
        )}
      </SortableContext>
    ),
    [rowId, status, ids, visible, epicChildren, selectedTaskId, compact],
  );

  return (
    <div
      ref={setNodeRef}
      data-vt-move
      data-board-cell
      data-status={status}
      style={gridRow ? { gridRow } : undefined}
      data-drop-state={dropState ?? undefined}
      className={cn(
        "flex min-w-0 flex-col rounded-xl",
        !strip && "p-1",
        compact ? "min-h-9 gap-1" : "min-h-14 gap-1.5",
        dropState === "valid" && "bg-accent/30 ring-1 ring-inset ring-primary/30",
        dropState === "invalid" && "cursor-not-allowed bg-error/5 ring-1 ring-inset ring-error/40",
      )}
    >
      {strip ? (
        <StripCell
          status={status}
          cell={cellKey(rowId, status)}
          count={tasks.length}
          attention={stripAttention(tasks)}
        />
      ) : null}
      <div className={strip ? "hidden" : "contents"}>
        {tasks.length > COLUMN_PREVIEW_COUNT ? (
          <Button
            variant="ghost-muted"
            size="xs"
            className="justify-start"
            aria-expanded={!collapsed}
            onClick={() => toggleCellCollapsed(rowId, status)}
          >
            {collapsed ? <ChevronsUpDownIcon /> : <ChevronsDownUpIcon />}
            {collapsed ? `Show all ${tasks.length}` : "Collapse"}
          </Button>
        ) : toggleRow ? (
          <div aria-hidden className="h-7 shrink-0 sm:h-6" />
        ) : null}
        {cards}
        {/* Under epic bands (gridRow is set) the header's + covers it, as in BoardLane. */}
        {status === "backlog" && tasks.length === 0 && !gridRow && projectId ? (
          <EditingControls hideWhenArchived>
            <Button
              variant="ghost-muted"
              size="xs"
              className="justify-start"
              onClick={() => usePalette.getState().openPalette({ kind: "new-task", projectId, epicId })}
            >
              <PlusIcon />
              Add task
            </Button>
          </EditingControls>
        ) : null}
        {hiddenCount > 0 ? (
          <Button
            variant="ghost-muted"
            size="xs"
            className="justify-start"
            onClick={() => toggleCellCollapsed(rowId, status)}
          >
            Show {hiddenCount} more
          </Button>
        ) : null}
      </div>
    </div>
  );
});
