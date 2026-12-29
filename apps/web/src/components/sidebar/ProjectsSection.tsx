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
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { BoardSnapshot, Project } from "@repo/contracts";
import { FolderPlusIcon, ListFilterIcon, SettingsIcon } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { Button } from "~/components/ui/button";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { usePalette } from "~/state/ui";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { ProjectScopeCombobox } from "~/components/project/ProjectScopeCombobox";
import { useApplyProjectOrder, useDroppedOrder } from "~/components/project/useApplyProjectOrder";
import { openTaskCounts } from "~/components/board/board.logic";
import {
  scrollToLane,
  useBoardFilters,
  useProjectFilter,
  useSetProjectScope,
} from "~/components/board/boardNavigation";
import { useTasksView } from "~/components/list/useTasksView";
import { moveAmongVisible } from "./projectsOrder.logic";
import { SidebarHeaderIconButton } from "./SidebarHeaderIconButton";

const NO_PROJECTS: ReadonlyArray<string> = [];

const collisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : closestCorners(args);
};

/**
 * "Projects": drag to reorder lanes, click to jump to a lane. With some projects ticked, only those are listed. The list
 * has no lanes: there every project stays listed, and a click shows that one alone, or every project again. Beside the
 * heading are the project filter and Add project.
 */
export function ProjectsSection({ board }: { board: BoardSnapshot }) {
  const [expanded, setExpanded] = useState(true);
  const applyProjectOrder = useApplyProjectOrder();
  const readOnly = useReadOnly();
  // In-progress-only looks across every project, so the project scope waits and every project is listed.
  const inProgressOnly = useBoardFilters().inProgress;
  const projectFilter = useProjectFilter();
  const scope = inProgressOnly ? NO_PROJECTS : projectFilter;
  const inList = useTasksView() === "list";
  const setProjectScope = useSetProjectScope();
  const { isMobile, setOpenMobile } = useSidebar();
  const counts = useMemo(() => openTaskCounts(board.tasks), [board.tasks]);
  const suppressClickRef = useRef(false);
  const headingRef = useRef<HTMLDivElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [allProjects, rememberDrop] = useDroppedOrder(board.projects);
  const allIds = useMemo(() => allProjects.map((p) => p.id), [allProjects]);
  const projects = useMemo(
    () => (scope.length && !inList ? allProjects.filter((p) => scope.includes(p.id)) : allProjects),
    [allProjects, scope, inList],
  );
  const ids = useMemo(() => projects.map((p) => p.id), [projects]);

  const ticked = allProjects.filter((p) => projectFilter.includes(p.id));

  const handleDragEnd = (event: DragEndEvent) => {
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const nextIds = moveAmongVisible(allIds, ids, String(active.id), String(over.id));
    if (!nextIds) return;
    rememberDrop(nextIds);
    applyProjectOrder(nextIds);
  };

  const handleSelect = (projectId: string) => {
    if (suppressClickRef.current) return;
    if (!inList) scrollToLane(projectId);
    else void setProjectScope(scope.length === 1 && scope[0] === projectId ? [] : [projectId]);
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarGroup>
      <div className="flex items-center">
        <div ref={headingRef} className="min-w-0 flex-1">
          <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            Projects
          </CollapsibleSectionHeader>
        </div>
        {allProjects.length > 0 ? (
          <>
            <ProjectScopeCombobox
              projects={allProjects}
              selectedIds={projectFilter}
              onChange={(next) => void setProjectScope(next)}
              onReorder={applyProjectOrder}
              anchor={headingRef}
              trigger={
                <SidebarHeaderIconButton
                  label={
                    ticked.length === 0
                      ? "Filter board by project"
                      : `Filter board by projects: ${ticked.map((p) => p.title).join(", ")}`
                  }
                />
              }
            >
              <ListFilterIcon className={cn("size-4", ticked.length > 0 && "text-primary!")} />
            </ProjectScopeCombobox>
            <EditingControls hideWhenArchived>
              <SidebarHeaderIconButton
                label="Add project"
                onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}
              >
                <FolderPlusIcon />
              </SidebarHeaderIconButton>
            </EditingControls>
          </>
        ) : null}
      </div>
      {!expanded ? null : projects.length === 0 ? (
        <div className="flex flex-col items-start gap-2 px-2 py-2">
          <p className="text-xs text-sidebar-muted-foreground">Each project gets a swimlane on the board.</p>
          <Button
            variant="outline"
            size="xs"
            disabled={readOnly}
            onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}
          >
            <FolderPlusIcon />
            Add a project
          </Button>
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={collisionDetection}
          modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
          onDragStart={() => {
            suppressClickRef.current = true;
          }}
          onDragEnd={handleDragEnd}
          onDragCancel={() => {
            window.setTimeout(() => {
              suppressClickRef.current = false;
            }, 0);
          }}
        >
          <SidebarMenu>
            <SortableContext items={ids} strategy={verticalListSortingStrategy}>
              {projects.map((project) => (
                <SortableProjectRow
                  key={project.id}
                  project={project}
                  shown={inList && scope.includes(project.id)}
                  openCount={counts.get(project.id) ?? 0}
                  onSelect={handleSelect}
                />
              ))}
            </SortableContext>
          </SidebarMenu>
        </DndContext>
      )}
    </SidebarGroup>
  );
}

const SortableProjectRow = memo(function SortableProjectRow({
  project,
  shown,
  openCount,
  onSelect,
}: {
  project: Project;
  /** Marks a project the list is narrowed to. */
  shown: boolean;
  openCount: number;
  onSelect: (projectId: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver } = useSortable({
    id: project.id,
    disabled: useReadOnly(),
  });
  const openSettingsPage = useOpenSettings();
  const openSettings = () => openSettingsPage("projects", { project: project.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "group/menu-item relative rounded-md",
        isDragging && "z-20 opacity-80",
        isOver && !isDragging && "ring-1 ring-inset ring-primary/40",
      )}
      data-sidebar="menu-item"
      data-slot="sidebar-menu-item"
    >
      <SidebarMenuButton
        {...attributes}
        // Only its dragging is off while the board is read-only: a click still shows the project.
        aria-disabled={undefined}
        {...listeners}
        isActive={shown}
        aria-current={shown || undefined}
        onClick={() => onSelect(project.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          openSettings();
        }}
      >
        <ProjectFavicon title={project.title} icon={project.icon} className="size-4" />
        <span className="min-w-0 flex-1 truncate">{project.title}</span>
        <span className="ms-auto shrink-0 pe-0.5 text-xs tabular-nums text-sidebar-muted-foreground/70 group-has-focus-visible/menu-item:opacity-0  [@media(hover:none)]:group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0">
          {openCount > 0 ? openCount : ""}
        </span>
      </SidebarMenuButton>
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label={`Project settings for ${project.title}`}
        className="absolute end-1 top-1/2 -translate-y-1/2 opacity-0 group-has-focus-visible/menu-item:opacity-100 [@media(hover:none)]:group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100"
        onClick={openSettings}
      >
        <SettingsIcon className="size-3.5" />
      </Button>
    </li>
  );
});
