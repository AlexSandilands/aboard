// Sortable project list adapted from T3 Code's LegacySidebar.tsx (MIT) — see NOTICE.
import {
  closestCorners,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Project } from "@repo/contracts";
import { type ReactNode, useMemo, useRef } from "react";
import { useApplyProjectOrder, useDroppedOrder } from "~/components/project/useApplyProjectOrder";
import { SidebarMenu } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";

const collisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : closestCorners(args);
};

// Enter clicks the project, so only Space picks it up, as with the board's cards.
const KEYBOARD_CODES = { start: ["Space"], cancel: ["Escape"], end: ["Space"] };

/** Every project in lane order, dragged into another one. The full sidebar and the rail draw their own rows. */
export function SortableProjects({
  projects: saved,
  className,
  children,
}: {
  projects: ReadonlyArray<Project>;
  className?: string;
  children: (project: Project) => ReactNode;
}) {
  const applyProjectOrder = useApplyProjectOrder();
  const [projects, rememberDrop] = useDroppedOrder(saved);
  const ids = useMemo(() => projects.map((p) => p.id), [projects]);
  // The click that ends a drag isn't one on the project.
  const dragged = useRef(false);
  const endDrag = () => {
    window.setTimeout(() => {
      dragged.current = false;
    }, 0);
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates, keyboardCodes: KEYBOARD_CODES }),
  );
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    endDrag();
    if (!over || active.id === over.id) return;
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const next = arrayMove(ids, from, to);
    rememberDrop(next);
    applyProjectOrder(next);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
      onDragStart={() => {
        dragged.current = true;
      }}
      onDragEnd={handleDragEnd}
      onDragCancel={endDrag}
    >
      <SidebarMenu
        className={className}
        onClickCapture={(event) => {
          if (dragged.current) event.stopPropagation();
        }}
      >
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          {projects.map(children)}
        </SortableContext>
      </SidebarMenu>
    </DndContext>
  );
}

/** What a project's row takes from the drag: props for its `li` and for the button it is dragged by. */
export function useSortableProject(projectId: string) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver } = useSortable({
    id: projectId,
    disabled: useReadOnly(),
  });
  return {
    isDragging,
    row: {
      ref: setNodeRef,
      style: { transform: CSS.Translate.toString(transform), transition },
      className: cn(
        "group/menu-item relative rounded-md",
        isDragging && "z-20 opacity-80",
        isOver && !isDragging && "ring-1 ring-inset ring-primary/40",
      ),
      "data-sidebar": "menu-item",
      "data-slot": "sidebar-menu-item",
    },
    // Only its dragging is off while the board is read-only: a click still shows the project.
    handle: { ...attributes, "aria-disabled": undefined, ...listeners },
  };
}
