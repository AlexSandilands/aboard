import type { BoardSnapshot, Project } from "@repo/contracts";
import { BookmarkIcon, ChevronDownIcon, FolderPlusIcon, LayersIcon, SlidersHorizontalIcon } from "lucide-react";
import { type ComponentProps, type MouseEvent, type ReactNode, useMemo, useState } from "react";
import { AttentionIcon } from "~/components/board/attention";
import { openTaskCounts } from "~/components/board/board.logic";
import { useBoardFilterParams } from "~/components/board/boardNavigation";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { isTapClick } from "~/components/board/pickPress";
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
import { LISTED_PROJECTS_LABEL, ListedProjects } from "./ListedProjects";
import { projectAttention } from "./projects.logic";
import { joinedRow, JumpToProjectButton, ProjectSettingsButton, ToggleProjectButton } from "./ProjectsSection";
import { SortableProjects, useSortableProject } from "./SortableProjects";
import { useProjectClick } from "./useProjectClick";
import { useSidebarProjects } from "./useSidebarProjects";
import { useFreshViews, ViewsList } from "./ViewsSection";

/** The sidebar between its brand row and its footer, as the rail: everything is an icon, with a label or a panel beside it. */
export function SidebarRailContent({ board }: { board: BoardSnapshot | undefined }) {
  const click = useProjectClick();
  return (
    <>
      <SidebarContent
        fixedHeader={
          // Lifted above the stage backdrop, whose fade bleeds below the brand row.
          <SidebarGroup className="z-[1] items-center gap-1">
            {board ? <RailAttention board={board} /> : null}
            <RailViews />
            <div aria-hidden className="mx-1 mt-1 h-px self-stretch bg-sidebar-border/60" />
          </SidebarGroup>
        }
      >
        <SidebarGroup aria-busy={!board} className="items-center">
          {board ? (
            <RailProjects board={board} click={click} />
          ) : (
            [0, 1, 2, 3].map((row) => <Skeleton key={row} className="m-2 size-4" />)
          )}
        </SidebarGroup>
      </SidebarContent>
    </>
  );
}

function RailButton({
  label,
  children,
  ...button
}: { label: string } & Omit<ComponentProps<typeof SidebarMenuButton>, "aria-label" | "size" | "tooltip">) {
  return (
    <Tooltip>
      <TooltipTrigger render={<SidebarMenuButton {...button} size="icon" aria-label={label} />}>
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
  padded = true,
  children,
}: {
  label: string;
  icon: ReactNode;
  /** What the panel holds narrows the board now. */
  active?: boolean;
  width?: "sm" | "md";
  /** False for content with an inset of its own. */
  padded?: boolean;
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
        <div className={cn("max-h-[min(36rem,var(--available-height))] overflow-y-auto", padded && "p-2")}>
          {children(() => setOpen(false))}
        </div>
      </PopoverPopup>
    </Popover>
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
  const { scope, hasLanes, onSelect, onToggle, onJump, showAll } = click;
  const [moreOpen, setMoreOpen] = useState(false);
  const { listed, more, allIds } = useSidebarProjects(board.projects);
  const counts = useMemo(() => openTaskCounts(board.tasks), [board.tasks]);
  const attention = useMemo(() => projectAttention(board.tasks), [board.tasks]);
  const filtered = scope.length > 0;
  const moreShown = more.filter((p) => scope.includes(p.id)).length;
  const list = (projects: ReadonlyArray<Project>) => (
    <SortableProjects projects={projects} allIds={allIds} className="items-center">
      {(project, index) => {
        const isShown = (p: Project | undefined) => p !== undefined && scope.includes(p.id);
        return (
          <RailProject
            key={project.id}
            project={project}
            shown={isShown(project)}
            filtered={filtered}
            joined={joinedRow(isShown(projects[index - 1]), isShown(project), isShown(projects[index + 1]))}
            openCount={counts.get(project.id) ?? 0}
            attention={attention.get(project.id) ?? null}
            onSelect={({ ctrlKey, metaKey, altKey }, touch) =>
              onSelect(project.id, { ctrlKey, metaKey, altKey, touch })
            }
            onToggle={() => onToggle(project.id)}
            onJump={hasLanes ? () => onJump(project.id) : null}
          />
        );
      }}
    </SortableProjects>
  );
  return (
    <div className="flex flex-col items-center gap-1">
      {board.projects.length > 0 ? (
        <RailButton label="All projects" isActive={!filtered} aria-current={!filtered || undefined} onClick={showAll}>
          <LayersIcon />
        </RailButton>
      ) : null}
      {listed.length > 0 ? list(listed) : null}
      {more.length > 0 ? (
        <RailButton
          label={
            moreOpen ? "Show fewer projects" : `${more.length} more${moreShown > 0 ? `, ${moreShown} showing` : ""}`
          }
          aria-expanded={moreOpen}
          className="relative"
          onClick={() => setMoreOpen((value) => !value)}
        >
          <ChevronDownIcon className={cn("transition-transform", moreOpen && "rotate-180")} />
          {moreShown > 0 && !moreOpen ? (
            <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-sidebar-foreground" />
          ) : null}
        </RailButton>
      ) : null}
      {more.length > 0 && moreOpen ? list(more) : null}
      {board.projects.length > 0 ? (
        <RailPanel label={LISTED_PROJECTS_LABEL} icon={<SlidersHorizontalIcon />} padded={false}>
          {() => <ListedProjects projects={board.projects} />}
        </RailPanel>
      ) : null}
      <EditingControls hideWhenArchived>
        <RailButton label="Add project" onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}>
          <FolderPlusIcon />
        </RailButton>
      </EditingControls>
    </div>
  );
}

function RailProject({
  project,
  shown,
  filtered,
  joined,
  openCount,
  attention,
  onSelect,
  onToggle,
  onJump,
}: {
  project: Project;
  shown: boolean;
  /** Some projects are left out, so the ones that aren't shown stand back. */
  filtered: boolean;
  joined: ReturnType<typeof joinedRow>;
  openCount: number;
  attention: "warning" | "error" | null;
  onSelect: (event: MouseEvent, touch: boolean) => void;
  onToggle: () => void;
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
    <li {...row} className={cn(row.className, !isDragging && joined.row)}>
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
              className={cn("relative", !isDragging && joined.button)}
              isActive={shown}
              aria-current={shown || undefined}
              aria-label={[project.title, count, attention ? "needs attention" : null].filter(Boolean).join(", ")}
              onClick={(event) => {
                // A finger has no hover, so a tap shows the label as well.
                const touch = isTapClick(event);
                if (touch) setLabelled("tap");
                onSelect(event, touch);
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
            className={cn("size-4.5 transition-opacity", dimmed && "opacity-45", filtered && dimmed && "grayscale")}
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
              <ToggleProjectButton project={project} shown={shown} filtered={filtered} onToggle={onToggle} />
              {onJump ? <JumpToProjectButton project={project} onJump={onJump} /> : null}
              <ProjectSettingsButton project={project} onOpen={openSettings} />
            </span>
          </div>
        </PopoverPopup>
      </Popover>
    </li>
  );
}
