import type { BoardSnapshot, Project } from "@repo/contracts";
import { BookmarkIcon, FolderPlusIcon, ListRestartIcon, SearchIcon } from "lucide-react";
import { type MouseEvent, type ReactNode, useMemo, useState } from "react";
import { AttentionIcon } from "~/components/board/attention";
import { openTaskCounts } from "~/components/board/board.logic";
import { useBoardFilterParams, useBoardFilters } from "~/components/board/boardNavigation";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { StatusDot } from "~/components/settings/shell/settingsLayout";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SidebarContent, SidebarGroup, SidebarMenuButton, useSidebar } from "~/components/ui/sidebar";
import { Skeleton } from "~/components/ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { activeView } from "~/components/views/views.logic";
import { usedKeyboardLast } from "~/lib/lastInput";
import { cn } from "~/lib/utils";
import { usePalette } from "~/state/ui";
import { useSavedViews } from "~/state/views";
import { AttentionList, useAttention } from "./AttentionSection";
import { projectAttention } from "./projects.logic";
import { JumpToProjectButton, ProjectSettingsButton } from "./ProjectsSection";
import { SidebarSearchHeader } from "./SidebarSearchHeader";
import { SortableProjects, useSortableProject } from "./SortableProjects";
import { useProjectClick } from "./useProjectClick";
import { useFreshViews, ViewsList } from "./ViewsSection";

/** The sidebar between its brand row and its footer, as the rail: everything is an icon, with a label or a panel beside it. */
export function SidebarRailContent({ board }: { board: BoardSnapshot | undefined }) {
  const click = useProjectClick();
  return (
    <>
      <SidebarContent
        fixedHeader={
          // Lifted above the stage backdrop, whose fade bleeds below the brand row.
          <SidebarGroup className="z-[1] gap-1">
            <RailSearch projects={board?.projects ?? []} />
            {board ? <RailAttention board={board} /> : null}
            <RailViews />
            <div aria-hidden className="mx-1 mt-1 h-px bg-sidebar-border/60" />
          </SidebarGroup>
        }
      >
        <SidebarGroup aria-busy={!board}>
          {board ? (
            <RailProjects board={board} click={click} />
          ) : (
            [0, 1, 2, 3].map((row) => <Skeleton key={row} className="m-2 size-4" />)
          )}
        </SidebarGroup>
      </SidebarContent>
      {/* Under the projects, its room kept while nothing is filtered, so filtering doesn't move the icons from under the pointer. */}
      <SidebarGroup className={cn("pb-0", click.scope.length === 0 && "invisible")}>
        <RailButton label="Show all projects" onClick={click.showAll}>
          <ListRestartIcon />
        </RailButton>
      </SidebarGroup>
    </>
  );
}

function RailButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<SidebarMenuButton size="icon" aria-label={label} onClick={onClick} />}>
        {children}
      </TooltipTrigger>
      <TooltipPopup side="right">{label}</TooltipPopup>
    </Tooltip>
  );
}

/** A button of the rail that opens a panel beside it. */
function RailPanel({
  label,
  icon,
  active = false,
  width = "sm",
  children,
}: {
  label: string;
  icon: ReactNode;
  /** What the panel holds narrows the board now. */
  active?: boolean;
  width?: "sm" | "md";
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Hidden with a panel open, the rail takes it along.
  const { open: sidebarOpen } = useSidebar();
  const shown = open && sidebarOpen;
  return (
    <Popover open={shown} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton size="icon" isActive={active || shown} aria-label={label} className="relative" />
              }
            />
          }
        >
          {icon}
        </TooltipTrigger>
        <TooltipPopup side="right">{label}</TooltipPopup>
      </Tooltip>
      <PopoverPopup side="right" align="start" sideOffset={12} padding="none" width={width} aria-label={label}>
        <div className="max-h-[min(36rem,var(--available-height))] overflow-y-auto p-2">
          {children(() => setOpen(false))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function RailSearch({ projects }: { projects: ReadonlyArray<Project> }) {
  const searching = useBoardFilters().text !== "";
  return (
    <RailPanel label="Search" icon={<SearchIcon />} active={searching} width="md">
      {() => <SidebarSearchHeader projects={projects} addProject={false} />}
    </RailPanel>
  );
}

function RailAttention({ board }: { board: BoardSnapshot }) {
  const attention = useAttention(board.tasks);
  if (attention.count === 0) return null;
  return (
    <RailPanel
      label={`Needs attention: ${attention.count}`}
      width="md"
      icon={
        <>
          <span className="inline-flex">
            <AttentionIcon severity={attention.severity} className="size-4" />
          </span>
          <span
            aria-hidden
            className={cn(
              "absolute top-0 right-0 min-w-3.5 rounded-full px-0.5 text-center text-3xs leading-3.5 font-semibold tabular-nums",
              attention.severity === "error" ? "bg-destructive text-white" : "bg-warning text-black",
            )}
          >
            {attention.count > 99 ? "99+" : attention.count}
          </span>
        </>
      }
    >
      {(close) => <AttentionList {...attention} projects={board.projects} onPick={close} />}
    </RailPanel>
  );
}

function RailViews() {
  const views = useSavedViews();
  const active = activeView(views, useBoardFilterParams());
  useFreshViews();
  if (views.length === 0) return null;
  return (
    <RailPanel label={active ? `Views: ${active.name}` : "Views"} icon={<BookmarkIcon />} active={active !== null}>
      {(close) => <ViewsList views={views} active={active} onPick={close} onRename={close} />}
    </RailPanel>
  );
}

function RailProjects({ board, click }: { board: BoardSnapshot; click: ReturnType<typeof useProjectClick> }) {
  const { scope, hasLanes, onSelect, onJump } = click;
  const counts = useMemo(() => openTaskCounts(board.tasks), [board.tasks]);
  const attention = useMemo(() => projectAttention(board.tasks), [board.tasks]);
  return (
    <>
      <SortableProjects projects={board.projects}>
        {(project) => (
          <RailProject
            key={project.id}
            project={project}
            shown={scope.includes(project.id)}
            filtered={scope.length > 0}
            openCount={counts.get(project.id) ?? 0}
            attention={attention.get(project.id) ?? null}
            onSelect={(event) => onSelect(project.id, event)}
            onJump={hasLanes ? () => onJump(project.id) : null}
          />
        )}
      </SortableProjects>
      <EditingControls hideWhenArchived>
        <div className="pt-1">
          <RailButton label="Add project" onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}>
            <FolderPlusIcon />
          </RailButton>
        </div>
      </EditingControls>
    </>
  );
}

function RailProject({
  project,
  shown,
  filtered,
  openCount,
  attention,
  onSelect,
  onJump,
}: {
  project: Project;
  shown: boolean;
  /** Some projects are left out, so the ones that aren't shown stand back. */
  filtered: boolean;
  openCount: number;
  attention: "warning" | "error" | null;
  onSelect: (event: MouseEvent) => void;
  onJump: (() => void) | null;
}) {
  const { row, handle, isDragging } = useSortableProject(project.id);
  const [labelled, setLabelled] = useState<"hover" | "tap" | null>(null);
  const { open: sidebarOpen } = useSidebar();
  const openSettingsPage = useOpenSettings();
  const openSettings = () => {
    setLabelled(null);
    openSettingsPage("projects", { project: project.id });
  };
  const count = openCount > 0 ? `${openCount} open` : "Nothing open";
  const dimmed = !shown && (filtered || openCount === 0);
  return (
    <li {...row}>
      <Popover
        open={labelled !== null && sidebarOpen && !isDragging}
        onOpenChange={(open, details) => {
          // A click is one on the project: the label stays as it is.
          // After a tap the browser moves a made-up mouse, which isn't someone leaving the project.
          if (details.reason === "trigger-press" || (labelled === "tap" && details.reason === "trigger-hover"))
            details.cancel();
          else setLabelled(open ? "hover" : null);
        }}
      >
        <PopoverTrigger
          openOnHover
          delay={80}
          closeDelay={80}
          render={
            <SidebarMenuButton
              {...handle}
              size="icon"
              className="relative"
              isActive={shown}
              aria-current={shown || undefined}
              aria-label={[project.title, count, attention ? "needs attention" : null].filter(Boolean).join(", ")}
              onClick={(event) => {
                // A finger has no hover, so a tap shows the label as well.
                if ((event.nativeEvent as PointerEvent).pointerType === "touch") setLabelled("tap");
                onSelect(event);
              }}
              onFocus={() => {
                if (usedKeyboardLast()) setLabelled("hover");
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                openSettings();
              }}
            />
          }
        >
          <ProjectFavicon
            title={project.title}
            icon={project.icon}
            className={cn("size-4.5 transition-opacity", dimmed && "opacity-45")}
          />
          {attention ? (
            <StatusDot
              tone={attention === "error" ? "danger" : "warning"}
              label="Needs attention"
              className="absolute top-1 right-1 size-1.5"
            />
          ) : null}
        </PopoverTrigger>
        <PopoverPopup
          side="right"
          sideOffset={8}
          padding="none"
          initialFocus={false}
          finalFocus={false}
          aria-label={project.title}
        >
          <div className="flex h-8 items-center gap-2 ps-3 pe-1 text-sm">
            <span className="max-w-60 truncate font-medium">{project.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{count}</span>
            <span className="flex shrink-0 items-center">
              {onJump ? <JumpToProjectButton project={project} onJump={onJump} /> : null}
              <ProjectSettingsButton project={project} onOpen={openSettings} />
            </span>
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}
