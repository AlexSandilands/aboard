import type { BoardSnapshot, Project } from "@repo/contracts";
import {
  ChevronDownIcon,
  FolderPlusIcon,
  LayersIcon,
  LocateFixedIcon,
  MinusIcon,
  PlusIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { type MouseEvent, type RefObject, useMemo, useRef, useState } from "react";
import { openTaskCounts } from "~/components/board/board.logic";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { usePalette } from "~/state/ui";
import { LISTED_PROJECTS_LABEL, ListedProjects } from "./ListedProjects";
import { SidebarHeaderIconButton } from "./SidebarHeaderIconButton";
import { SortableProjects, useSortableProject } from "./SortableProjects";
import { useProjectClick } from "./useProjectClick";
import { useSidebarProjects } from "./useSidebarProjects";

/**
 * "Projects": the rows say and set what the board shows (see `clickProject`), and the button beside the heading only
 * chooses which of them are listed. The ones left out are under "more". Drag to reorder lanes.
 */
export function ProjectsSection({ board }: { board: BoardSnapshot }) {
  const [expanded, setExpanded] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);
  const readOnly = useReadOnly();
  const { scope, hasLanes, onSelect, onToggle, onJump, showAll } = useProjectClick();
  const { listed, more, allIds } = useSidebarProjects(board.projects);
  const counts = useMemo(() => openTaskCounts(board.tasks), [board.tasks]);
  const allOpen = board.projects.reduce((sum, p) => sum + (counts.get(p.id) ?? 0), 0);
  const headingRef = useRef<HTMLDivElement>(null);
  const filtered = scope.length > 0;
  const moreShown = more.filter((p) => scope.includes(p.id)).length;

  const list = (projects: ReadonlyArray<Project>) => (
    <SortableProjects projects={projects} allIds={allIds}>
      {(project, index) => {
        const isShown = (p: Project | undefined) => p !== undefined && scope.includes(p.id);
        return (
          <ProjectRow
            key={project.id}
            project={project}
            shown={isShown(project)}
            filtered={filtered}
            joined={joinedRow(isShown(projects[index - 1]), isShown(project), isShown(projects[index + 1]))}
            openCount={counts.get(project.id) ?? 0}
            onSelect={(event) => onSelect(project.id, event)}
            onToggle={() => onToggle(project.id)}
            onJump={hasLanes ? () => onJump(project.id) : null}
          />
        );
      }}
    </SortableProjects>
  );

  return (
    <SidebarGroup>
      <div className="flex items-center">
        <div ref={headingRef} className="min-w-0 flex-1">
          <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            Projects
          </CollapsibleSectionHeader>
        </div>
        {board.projects.length > 0 ? (
          <>
            <ListedProjectsMenu projects={board.projects} anchor={headingRef} />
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
      {!expanded ? null : board.projects.length === 0 ? (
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
        <div className="flex flex-col gap-1">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton isActive={!filtered} aria-current={!filtered || undefined} onClick={showAll}>
                <LayersIcon />
                <span className="min-w-0 flex-1 truncate">All projects</span>
                <span className="ms-auto shrink-0 pe-0.5 text-xs text-sidebar-faint-70 tabular-nums">
                  {allOpen > 0 ? allOpen : ""}
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
          {listed.length > 0 ? list(listed) : null}
          {more.length > 0 ? (
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton aria-expanded={moreOpen} onClick={() => setMoreOpen((value) => !value)}>
                  <ChevronDownIcon className={cn("transition-transform", moreOpen && "rotate-180")} />
                  <span className="min-w-0 flex-1 truncate">{moreOpen ? "Show fewer" : `${more.length} more`}</span>
                  {moreShown > 0 && !moreOpen ? (
                    <span className="ms-auto shrink-0 pe-0.5 text-xs text-sidebar-foreground tabular-nums">
                      {moreShown} showing
                    </span>
                  ) : null}
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          ) : null}
          {more.length > 0 && moreOpen ? list(more) : null}
        </div>
      )}
    </SidebarGroup>
  );
}

function ListedProjectsMenu({
  projects,
  anchor,
}: {
  projects: ReadonlyArray<Project>;
  anchor: RefObject<HTMLDivElement | null>;
}) {
  return (
    <Popover>
      <PopoverTrigger render={<SidebarHeaderIconButton label={LISTED_PROJECTS_LABEL} />}>
        <SlidersHorizontalIcon />
      </PopoverTrigger>
      <PopoverPopup align="start" anchor={anchor} padding="none" width="sm" aria-label={LISTED_PROJECTS_LABEL}>
        <ListedProjects projects={projects} />
      </PopoverPopup>
    </Popover>
  );
}

/**
 * What makes neighbouring shown rows one block: no corners where they meet, and the gap between them filled. For the
 * row's `li` and its button.
 */
export function joinedRow(above: boolean, shown: boolean, below: boolean): { row: string; button: string } {
  return {
    row: cn(
      shown &&
        below &&
        "after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-1 after:bg-sidebar-row-selected",
    ),
    button: cn(shown && above && "rounded-t-none", shown && below && "rounded-b-none"),
  };
}

/** What the plus or minus of a project does. */
const toggleLabel = (title: string, shown: boolean, filtered: boolean) =>
  shown ? `Stop showing ${title}` : filtered ? `Also show ${title}` : `Show only ${title}`;

function ProjectRow({
  project,
  shown,
  filtered,
  joined,
  openCount,
  onSelect,
  onToggle,
  onJump,
}: {
  project: Project;
  /** Marks a project the board or the list is narrowed to. */
  shown: boolean;
  /** The board or the list is narrowed, so the projects that aren't shown stand back. */
  filtered: boolean;
  joined: ReturnType<typeof joinedRow>;
  openCount: number;
  onSelect: (event: MouseEvent) => void;
  onToggle: () => void;
  /** Null in the list, which has no lanes to go to. */
  onJump: (() => void) | null;
}) {
  const { row, handle, pointerHandle, isDragging } = useSortableProject(project.id);
  const openSettingsPage = useOpenSettings();
  const openSettings = () => openSettingsPage("projects", { project: project.id });
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    openSettings();
  };
  const dimmed = filtered && !shown;
  const label = toggleLabel(project.title, shown, filtered);
  return (
    <li {...row} className={cn(row.className, !isDragging && joined.row)}>
      <SidebarMenuButton
        {...handle}
        isActive={shown}
        aria-current={shown || undefined}
        // A touch screen has no hover to show the buttons, so there they always show, beside the count.
        className={cn(
          onJump ? "[@media(hover:none)]:pe-15" : "[@media(hover:none)]:pe-8",
          dimmed && "text-sidebar-faint-60",
          !isDragging && joined.button,
        )}
        onClick={onSelect}
        onContextMenu={onContextMenu}
      >
        <ProjectFavicon
          title={project.title}
          icon={project.icon}
          className={cn(
            "size-4 group-has-focus-visible/menu-item:opacity-0 group-hover/menu-item:opacity-0",
            dimmed && "dim-45 dark:grayscale",
          )}
        />
        <span
          className={
            onJump
              ? "min-w-0 flex-1 truncate group-has-focus-visible/menu-item:pe-7 group-hover/menu-item:pe-7"
              : "min-w-0 flex-1 truncate"
          }
        >
          {project.title}
        </span>
        <span className="ms-auto shrink-0 pe-0.5 text-xs tabular-nums text-sidebar-faint-70 group-has-focus-visible/menu-item:opacity-0 group-hover/menu-item:opacity-0">
          {openCount > 0 ? openCount : ""}
        </span>
      </SidebarMenuButton>
      {/* Over the icon. On a touch screen it stays unseen, and a tap on the icon still adds or removes the project. */}
      <button
        type="button"
        aria-label={label}
        title={label}
        {...pointerHandle}
        // The rest of the row's clicks mean the same here.
        onClick={(event) => (event.altKey && onJump ? onJump() : onToggle())}
        onContextMenu={onContextMenu}
        className="group/toggle absolute inset-y-0 start-0 flex w-8.5 cursor-pointer items-center justify-center rounded-[var(--control-radius)] opacity-0 outline-hidden group-has-focus-visible/menu-item:opacity-100 group-hover/menu-item:opacity-100"
      >
        <span className="flex size-5 items-center justify-center rounded-md bg-sidebar-foreground/12 text-sidebar-foreground ring-ring group-hover/toggle:bg-sidebar-foreground group-hover/toggle:text-sidebar group-focus-visible/toggle:ring-2">
          {shown ? <MinusIcon className="size-3.5" /> : <PlusIcon className="size-3.5" />}
        </span>
      </button>
      {/* Unseen, they let a tap through to the project. */}
      <div className="pointer-events-none absolute end-1 top-1/2 flex -translate-y-1/2 items-center opacity-0 group-has-focus-visible/menu-item:pointer-events-auto group-has-focus-visible/menu-item:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100">
        {onJump ? <JumpToProjectButton project={project} onJump={onJump} /> : null}
        <ProjectSettingsButton project={project} onOpen={openSettings} />
      </div>
    </li>
  );
}

/** The plus or minus as a button of its own, for the rail's label. */
export function ToggleProjectButton({
  project,
  shown,
  filtered,
  onToggle,
}: {
  project: Project;
  shown: boolean;
  filtered: boolean;
  onToggle: () => void;
}) {
  const label = toggleLabel(project.title, shown, filtered);
  return (
    <Button variant="ghost-muted" size="icon-xs" aria-label={label} title={label} onClick={onToggle}>
      {shown ? <MinusIcon className="size-3.5" /> : <PlusIcon className="size-3.5" />}
    </Button>
  );
}

export function JumpToProjectButton({ project, onJump }: { project: Project; onJump: () => void }) {
  return (
    <Button
      variant="ghost-muted"
      size="icon-xs"
      aria-label={`Go to ${project.title} on the board`}
      title="Go to its lane (Alt+click)"
      onClick={onJump}
    >
      <LocateFixedIcon className="size-3.5" />
    </Button>
  );
}

export function ProjectSettingsButton({ project, onOpen }: { project: Project; onOpen: () => void }) {
  return (
    <Button
      variant="ghost-muted"
      size="icon-xs"
      aria-label={`Project settings for ${project.title}`}
      title="Project settings"
      onClick={onOpen}
    >
      <SettingsIcon className="size-3.5" />
    </Button>
  );
}
