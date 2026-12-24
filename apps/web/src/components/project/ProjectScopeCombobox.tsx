// Adapted from T3 Code (the project scope combobox in Sidebar.tsx), MIT — see NOTICE.
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Project } from "@repo/contracts";
import { CheckIcon, FolderIcon, SettingsIcon } from "lucide-react";
import { useMemo, useRef, useState, type MouseEvent, type ReactElement, type ReactNode, type RefObject } from "react";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { cn } from "~/lib/utils";
import { useDroppedOrder } from "./useApplyProjectOrder";
import { ALL_PROJECTS_VALUE, nextProjectScope, reorderFromMenuDrop } from "./projectScopeCombobox.logic";

interface ScopeItem {
  value: string;
  label: string;
}

const ALL_PROJECTS: ScopeItem = { value: ALL_PROJECTS_VALUE, label: "All projects" };

/**
 * A multi-select over the projects, with search, favicons and (optionally) a settings gear per row. Nothing ticked is the whole
 * board, which the "All projects" row stands for. The board's sidebar filter and the Stats window both use it, each
 * turning the ids into its own URL. With `onReorder`, the project rows can be dragged to change the board's project order
 * (not while a search narrows the list; "All projects" stays on top).
 */
export function ProjectScopeCombobox({
  projects: givenProjects,
  selectedIds,
  onChange,
  trigger,
  children,
  anchor,
  projectSettings = true,
  onReorder,
}: {
  projects: ReadonlyArray<Project>;
  selectedIds: ReadonlyArray<string>;
  /** The ids ticked now; empty for the whole board. */
  onChange: (ids: string[]) => void;
  /** The element the trigger renders as (a button), given the trigger's props. */
  trigger: ReactElement;
  /** What the trigger shows. */
  children: ReactNode;
  /** What the popup lines up under; the trigger when not given. */
  anchor?: RefObject<Element | null>;
  /** A settings gear on each project row, and right-click, open that project's settings. */
  projectSettings?: boolean;
  /** Dragging a project row calls this with every project's id in the new order. */
  onReorder?: (ids: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [projects, rememberDrop] = useDroppedOrder(givenProjects);
  // Set while a row is dragged and just after, so the click that ends the drag doesn't tick or untick the row.
  const draggingRef = useRef(false);
  // No keyboard sensor: the arrow keys and Space belong to the combobox.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const canDrag = !!onReorder && query.trim() === "";
  const endDrag = () => {
    window.setTimeout(() => {
      draggingRef.current = false;
    }, 0);
  };
  const handleDragEnd = (event: DragEndEvent) => {
    endDrag();
    const next = reorderFromMenuDrop(
      projectIds,
      String(event.active.id),
      event.over ? String(event.over.id) : null,
      query,
    );
    if (!next || !onReorder) return;
    rememberDrop(next);
    onReorder(next);
  };
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const openSettings = useOpenSettings();
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const items = useMemo<ScopeItem[]>(
    () => [ALL_PROJECTS, ...projects.map((p) => ({ value: p.id, label: p.title }))],
    [projects],
  );
  const anySelected = projects.some((p) => selectedIds.includes(p.id));
  // "All projects" counts as the selected row while no project is.
  const value = useMemo(
    () => (anySelected ? items.filter((item) => selectedIds.includes(item.value)) : [ALL_PROJECTS]),
    [items, selectedIds, anySelected],
  );

  return (
    <Combobox
      multiple
      items={items}
      autoHighlight
      itemToStringLabel={(item: ScopeItem) => item.label}
      isItemEqualToValue={(a: ScopeItem, b: ScopeItem) => a.value === b.value}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
      onInputValueChange={setQuery}
      value={value}
      onValueChange={(next: ScopeItem[]) => {
        if (draggingRef.current) return;
        onChange(
          nextProjectScope(
            value.map((item) => item.value),
            next.map((item) => item.value),
          ),
        );
      }}
    >
      <ComboboxTrigger ref={triggerRef} render={trigger}>
        {children}
      </ComboboxTrigger>
      <ComboboxPopup
        align="start"
        anchor={anchor ?? triggerRef}
        className="max-w-[min(18rem,var(--available-width))] overflow-hidden"
      >
        <ComboboxSearchInput aria-label="Search projects" placeholder="Search projects..." />
        <ComboboxEmpty>No matching projects.</ComboboxEmpty>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
          onDragStart={() => {
            draggingRef.current = true;
          }}
          onDragEnd={handleDragEnd}
          onDragCancel={endDrag}
        >
          <SortableContext items={projectIds} strategy={verticalListSortingStrategy}>
            <ComboboxList>
              {(item: ScopeItem) => {
                const project = projectById.get(item.value) ?? null;
                const ticked = value.some((v) => v.value === item.value);
                return (
                  <ScopeRow
                    key={item.value}
                    item={item}
                    draggable={canDrag && !!project}
                    onContextMenu={(event) => {
                      if (!project || !projectSettings) return;
                      event.preventDefault();
                      setOpen(false);
                      openSettings("projects", { project: project.id });
                    }}
                  >
                    {/* A plain tick in a fixed slot, so the icons and names line up whether or not a row is ticked. */}
                    <span
                      aria-hidden="true"
                      className="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                    >
                      {ticked ? <CheckIcon className="size-4" /> : null}
                    </span>
                    {project ? (
                      <ProjectFavicon title={project.title} icon={project.icon} className="size-4 shrink-0" />
                    ) : (
                      <FolderIcon className="size-4 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm">{item.label}</span>
                    {project && projectSettings ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={`Project settings for ${project.title}`}
                        className="ml-auto"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          setOpen(false);
                          openSettings("projects", { project: project.id });
                        }}
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </ScopeRow>
                );
              }}
            </ComboboxList>
          </SortableContext>
        </DndContext>
      </ComboboxPopup>
    </Combobox>
  );
}

/** One row of the menu; a project row can be dragged when `draggable`. */
function ScopeRow({
  item,
  draggable,
  onContextMenu,
  children,
}: {
  item: ScopeItem;
  draggable: boolean;
  onContextMenu: (event: MouseEvent) => void;
  children: ReactNode;
}) {
  // The "All projects" row isn't in the sortable list, so it is never dragged or dropped onto.
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.value,
    disabled: !draggable,
  });
  return (
    <ComboboxItem
      ref={item.value === ALL_PROJECTS_VALUE ? undefined : setNodeRef}
      hideIndicator
      value={item}
      // In the capture phase, because the item's own pointerdown handler prevents the default (to keep focus in the
      // search box) and dnd-kit ignores a pointerdown that has been prevented. Only the pointer listener: dnd-kit's role
      // and tabIndex would replace the option's own. The settings gear isn't a drag handle.
      onPointerDownCapture={(event) => {
        if (!draggable || (event.target as Element).closest("button")) return;
        listeners?.onPointerDown?.(event);
      }}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && "relative z-20 bg-accent opacity-90 shadow-sm")}
      onContextMenu={onContextMenu}
    >
      {children}
    </ComboboxItem>
  );
}
