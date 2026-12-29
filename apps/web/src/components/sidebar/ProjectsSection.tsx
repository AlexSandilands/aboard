import type { BoardSnapshot, Project } from "@repo/contracts";
import { FolderPlusIcon, LocateFixedIcon, SettingsIcon } from "lucide-react";
import { type MouseEvent, useMemo, useState } from "react";
import { openTaskCounts } from "~/components/board/board.logic";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { SidebarGroup, SidebarMenuButton } from "~/components/ui/sidebar";
import { useReadOnly } from "~/state/connection";
import { usePalette } from "~/state/ui";
import { SortableProjects, useSortableProject } from "./SortableProjects";
import { useProjectClick } from "./useProjectClick";

/**
 * "Projects": drag to reorder lanes, click to show one alone (see `clickProject`). Every project stays listed, with the
 * shown ones marked. On the board the target button goes to a project's lane.
 */
export function ProjectsSection({ board }: { board: BoardSnapshot }) {
  const [expanded, setExpanded] = useState(true);
  const readOnly = useReadOnly();
  const { scope, hasLanes, onSelect, onJump, showAll } = useProjectClick();
  const counts = useMemo(() => openTaskCounts(board.tasks), [board.tasks]);

  return (
    <SidebarGroup>
      <div className="flex items-center">
        <div className="min-w-0 flex-1">
          <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            Projects
          </CollapsibleSectionHeader>
        </div>
        {scope.length > 0 ? (
          <Button variant="ghost-muted" size="xs" onClick={showAll}>
            Show all
          </Button>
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
        <SortableProjects projects={board.projects}>
          {(project) => (
            <ProjectRow
              key={project.id}
              project={project}
              shown={scope.includes(project.id)}
              openCount={counts.get(project.id) ?? 0}
              onSelect={(event) => onSelect(project.id, event)}
              onJump={hasLanes ? () => onJump(project.id) : null}
            />
          )}
        </SortableProjects>
      )}
    </SidebarGroup>
  );
}

function ProjectRow({
  project,
  shown,
  openCount,
  onSelect,
  onJump,
}: {
  project: Project;
  /** Marks a project the board or the list is narrowed to. */
  shown: boolean;
  openCount: number;
  onSelect: (event: MouseEvent) => void;
  /** Null in the list, which has no lanes to go to. */
  onJump: (() => void) | null;
}) {
  const { row, handle } = useSortableProject(project.id);
  const openSettingsPage = useOpenSettings();
  const openSettings = () => openSettingsPage("projects", { project: project.id });
  return (
    <li {...row}>
      <SidebarMenuButton
        {...handle}
        isActive={shown}
        aria-current={shown || undefined}
        // A touch screen has no hover to show the buttons, so there they always show, beside the count.
        className={onJump ? "[@media(hover:none)]:pe-15" : "[@media(hover:none)]:pe-8"}
        onClick={onSelect}
        onContextMenu={(event) => {
          event.preventDefault();
          openSettings();
        }}
      >
        <ProjectFavicon title={project.title} icon={project.icon} className="size-4" />
        <span
          className={
            onJump
              ? "min-w-0 flex-1 truncate group-has-focus-visible/menu-item:pe-7 group-hover/menu-item:pe-7"
              : "min-w-0 flex-1 truncate"
          }
        >
          {project.title}
        </span>
        <span className="ms-auto shrink-0 pe-0.5 text-xs tabular-nums text-sidebar-muted-foreground/70 group-has-focus-visible/menu-item:opacity-0 group-hover/menu-item:opacity-0">
          {openCount > 0 ? openCount : ""}
        </span>
      </SidebarMenuButton>
      {/* Unseen, they let a tap through to the project. */}
      <div className="pointer-events-none absolute end-1 top-1/2 flex -translate-y-1/2 items-center opacity-0 group-has-focus-visible/menu-item:pointer-events-auto group-has-focus-visible/menu-item:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100">
        {onJump ? <JumpToProjectButton project={project} onJump={onJump} /> : null}
        <ProjectSettingsButton project={project} onOpen={openSettings} />
      </div>
    </li>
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
