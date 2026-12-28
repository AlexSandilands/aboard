import {
  closestCenter,
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  MeasuringStrategy,
  pointerWithin,
  useDndContext,
  useDroppable,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowLeftToLineIcon, ArrowRightToLineIcon, GripVerticalIcon } from "lucide-react";
import { useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { DragKeys } from "~/components/shared/DragKeys";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useSortableSensors } from "~/hooks/useSortableSensors";
import { cn } from "~/lib/utils";
import { useSectionLayout, useTaskPanelPrefs } from "~/state/ui";
import {
  groupOf,
  isGroup,
  PART_TITLES,
  type BlockId,
  type GroupId,
  type PartId,
  type RowId,
  type SectionLayout,
} from "./pageLayout.logic";
import { SECTION_COLUMN_TITLES, type SectionColumn } from "./sections.logic";

type Dragged =
  | { type: "block"; id: BlockId }
  | { type: "row"; id: RowId }
  /** Where something can land although there is nothing in it. */
  | { type: "column"; id: SectionColumn }
  | { type: "group"; id: GroupId };

/** What a droppable carries: `empty` is a column or group with nothing in it. */
type DropData = { item?: Dragged; empty?: boolean };

const read = (item: { data: { current?: unknown } } | null) => (item?.data.current as DropData)?.item;
const modifiers = [restrictToVerticalAxis];
const measuring = { droppable: { strategy: MeasuringStrategy.Always } };

/** A block lands among blocks and a row among rows; an empty column or group takes one too. */
const collisionDetection: CollisionDetection = (args) => {
  const type = read(args.active)?.type;
  const of = (kind: Dragged["type"]) =>
    args.droppableContainers.filter((c) => !c.disabled && (c.data.current as DropData)?.item?.type === kind);
  const same = of(type === "block" ? "block" : "row");
  const holders = of(type === "block" ? "column" : "group");
  const hits = pointerWithin({ ...args, droppableContainers: same });
  if (hits.length) return hits;
  const around = pointerWithin({ ...args, droppableContainers: holders });
  if (around.length) return around;
  // The arrow keys have no pointer to be within anything, so an empty one is a place to land like the items are.
  const empty = args.pointerCoordinates ? [] : holders.filter((c) => (c.data.current as DropData)?.empty);
  return closestCenter({ ...args, droppableContainers: [...same, ...empty] });
};

/**
 * The page's parts as they are laid out, each with a switch to hide it: drag a card or a whole group, or a section
 * within or between groups. In the task window they are listed by column, and a block can cross to the other one.
 */
export function SectionsList({ inWindow }: { inWindow: boolean }) {
  const layout = useSectionLayout();
  const moveBlock = useTaskPanelPrefs((s) => s.moveBlock);
  const moveBlockToColumn = useTaskPanelPrefs((s) => s.moveBlockToColumn);
  const moveRow = useTaskPanelPrefs((s) => s.moveRow);
  const moveRowToGroup = useTaskPanelPrefs((s) => s.moveRowToGroup);
  const restoreSections = useTaskPanelPrefs((s) => s.restoreSections);
  const sensors = useSortableSensors();
  // The layout a drag started from, while there is one: a cancelled drag goes back to it.
  const beforeRef = useRef<SectionLayout | null>(null);

  // Crossing into another column or group moves it there as it goes, so that list makes room for it.
  const onDragOver = ({ active, over }: DragOverEvent) => {
    const from = read(active);
    const to = read(over);
    // A cancelled drag can still report where it was over.
    if (!beforeRef.current || !from || !to || from.id === to.id) return;
    if (from.type === "block" && inWindow) {
      const column = to.type === "column" ? to.id : to.type === "block" ? layout.columns[to.id] : null;
      if (column && column !== layout.columns[from.id])
        moveBlockToColumn(from.id, column, to.type === "block" ? to.id : undefined);
    }
    if (from.type === "row") {
      const group = to.type === "group" ? to.id : to.type === "row" ? groupOf(layout.rows, to.id) : null;
      if (group && group !== groupOf(layout.rows, from.id))
        moveRowToGroup(from.id, group, to.type === "row" ? to.id : undefined);
    }
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    beforeRef.current = null;
    const from = read(active);
    const to = read(over);
    if (!from || !to || from.id === to.id) return;
    if (from.type === "block" && to.type === "block") moveBlock(from.id, to.id);
    if (from.type === "row" && to.type === "row") moveRow(from.id, to.id);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      modifiers={modifiers}
      measuring={measuring}
      onDragStart={() => {
        beforeRef.current = layout;
      }}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      // What was dragged may have crossed over already.
      onDragCancel={() => {
        if (beforeRef.current) restoreSections(beforeRef.current);
        beforeRef.current = null;
      }}
    >
      <DragKeys />
      {inWindow ? (
        (["main", "rail"] as const).map((column) => (
          <Column key={column} column={column} blocks={layout.blocks.filter((b) => layout.columns[b] === column)} />
        ))
      ) : (
        <Column blocks={layout.blocks} />
      )}
      {/* Portaled: the popup's own transform would offset a fixed overlay inside it. */}
      {createPortal(<Overlay />, document.body)}
    </DndContext>
  );
}

function Overlay() {
  const item = read(useDndContext().active);
  return (
    <DragOverlay dropAnimation={null}>
      {item ? (
        <div className="flex h-8 items-center gap-1.5 rounded-md bg-popover pe-2 text-xs shadow-md ring-1 ring-border">
          <span className="flex size-6 items-center justify-center text-muted-foreground">
            <GripVerticalIcon className="size-3.5" />
          </span>
          <span className={cn(isGroup(item.id) && "font-medium")}>{PART_TITLES[item.id as PartId]}</span>
          {isGroup(item.id) ? <span className="text-muted-foreground">group</span> : null}
        </div>
      ) : null}
    </DragOverlay>
  );
}

function Column({ column, blocks }: { column?: SectionColumn; blocks: BlockId[] }) {
  const headingId = useId();
  const { setNodeRef } = useDroppable({
    id: `column:${column}`,
    data: { item: { type: "column", id: column }, empty: blocks.length === 0 },
    disabled: !column,
  });
  return (
    <div className="flex flex-col gap-1">
      <p id={headingId} className="px-1 text-2xs font-medium text-muted-foreground">
        {column ? SECTION_COLUMN_TITLES[column] : "Sections"}
      </p>
      <SortableContext items={blocks.map((b) => `block:${b}`)} strategy={verticalListSortingStrategy}>
        <ul ref={setNodeRef} aria-labelledby={headingId} className="flex min-h-8 flex-col gap-0.5">
          {column === "rail" ? null : (
            <li className="flex h-8 items-center gap-1.5 ps-7.5 pe-1 text-xs text-muted-foreground">
              <span className="flex-1">Now</span>
              Always first
            </li>
          )}
          {blocks.map((id) => (
            <Block key={id} id={id} column={column} />
          ))}
          {blocks.length === 0 ? <Empty>Drag a section or group here</Empty> : null}
        </ul>
      </SortableContext>
    </div>
  );
}

const Empty = ({ children }: { children: ReactNode }) => (
  <li className="flex h-8 items-center justify-center rounded-md border border-dashed border-border text-2xs text-muted-foreground">
    {children}
  </li>
);

/** What a sortable item needs, with the other kind of item switched off as a target while one is dragged. */
function useItem(item: Dragged) {
  const dragged = read(useDndContext().active);
  const sortable = useSortable({
    id: `${item.type}:${item.id}`,
    data: { item },
    disabled: { draggable: false, droppable: !!dragged && dragged.type !== item.type },
  });
  return {
    ...sortable,
    style: { transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition },
  };
}

function Grip({ title, item }: { title: string; item: ReturnType<typeof useItem> }) {
  return (
    <button
      type="button"
      ref={item.setActivatorNodeRef}
      {...item.attributes}
      {...item.listeners}
      aria-label={`Reorder ${title}`}
      className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
    >
      <GripVerticalIcon className="size-3.5" />
    </button>
  );
}

function Shown({ id, labelId }: { id: PartId; labelId: string }) {
  const setHidden = useTaskPanelPrefs((s) => s.setPartHidden);
  const hidden = useSectionLayout().hidden.includes(id);
  return (
    <Switch size="sm" aria-labelledby={labelId} checked={!hidden} onCheckedChange={(shown) => setHidden(id, !shown)} />
  );
}

function Block({ id, column }: { id: BlockId; column: SectionColumn | undefined }) {
  const item = useItem({ type: "block", id });
  const moveToColumn = useTaskPanelPrefs((s) => s.moveBlockToColumn);
  const labelId = useId();
  const hidden = useSectionLayout().hidden.includes(id);
  const title = PART_TITLES[id];
  const moveLabel = column === "main" ? "Move to side column" : "Move to main column";
  return (
    <li
      ref={item.setNodeRef}
      style={item.style}
      className={cn("rounded-md bg-popover", item.isDragging && "opacity-40")}
    >
      <div className="flex h-8 items-center gap-1.5 pe-1 text-xs">
        <Grip title={isGroup(id) ? `${title} group` : title} item={item} />
        <span
          id={labelId}
          className={cn("min-w-0 flex-1 truncate", isGroup(id) && "font-medium", hidden && "text-muted-foreground")}
        >
          {title}
        </span>
        {column ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={`${moveLabel}: ${title}`}
                  onClick={() => moveToColumn(id, column === "main" ? "rail" : "main")}
                />
              }
            >
              {column === "main" ? <ArrowRightToLineIcon /> : <ArrowLeftToLineIcon />}
            </TooltipTrigger>
            <TooltipPopup side="left">{moveLabel}</TooltipPopup>
          </Tooltip>
        ) : null}
        <Shown id={id} labelId={labelId} />
      </div>
      {isGroup(id) ? <GroupRows group={id} dimmed={hidden} /> : null}
    </li>
  );
}

function GroupRows({ group, dimmed }: { group: GroupId; dimmed: boolean }) {
  const rows = useSectionLayout().rows[group];
  const { setNodeRef } = useDroppable({
    id: `group:${group}`,
    data: { item: { type: "group", id: group }, empty: rows.length === 0 },
  });
  return (
    <SortableContext items={rows.map((r) => `row:${r}`)} strategy={verticalListSortingStrategy}>
      <ul
        ref={setNodeRef}
        aria-label={PART_TITLES[group]}
        className={cn("ms-3 flex flex-col border-s border-border/65 ps-2", dimmed && "opacity-50")}
      >
        {rows.map((id) => (
          <Row key={id} id={id} />
        ))}
        {rows.length === 0 ? <Empty>Drag a section here</Empty> : null}
      </ul>
    </SortableContext>
  );
}

function Row({ id }: { id: RowId }) {
  const item = useItem({ type: "row", id });
  const labelId = useId();
  const hidden = useSectionLayout().hidden.includes(id);
  return (
    <li
      ref={item.setNodeRef}
      style={item.style}
      className={cn("flex h-7 items-center gap-1 rounded-md bg-popover pe-1 text-xs", item.isDragging && "opacity-40")}
    >
      <Grip title={PART_TITLES[id]} item={item} />
      <span id={labelId} className={cn("min-w-0 flex-1 truncate", hidden && "text-muted-foreground")}>
        {PART_TITLES[id]}
      </span>
      <Shown id={id} labelId={labelId} />
    </li>
  );
}
