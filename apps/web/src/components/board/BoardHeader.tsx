import { taskLabel, type Project } from "@repo/contracts";
import { BookmarkIcon, GroupIcon, ListFilterIcon, Rows3Icon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import { memo } from "react";
import { BoardSwitcher } from "~/components/boards/BoardSwitcher";
import { newTaskIntent } from "~/components/command/newTask.logic";
import { LabelChip, useLabelColors } from "~/components/labels/LabelChip";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { useShortcutLabel } from "~/components/layout/useKeybindings";
import { useTasksView } from "~/components/list/useTasksView";
import { ViewSwitch } from "~/components/list/ViewSwitch";
import { NotificationsBell } from "~/components/notifications/NotificationsBell";
import { PauseSailButton } from "~/components/sail/PauseSailButton";
import { SetUpButton } from "~/components/setup/SetUpButton";
import { Button } from "~/components/ui/button";
import { Kbd, KbdGroup } from "~/components/ui/kbd";
import { SidebarTrigger, useSidebar } from "~/components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { activeView } from "~/components/views/views.logic";
import { cn } from "~/lib/utils";
import { useBoardTask, useSailStatus } from "~/state/queries";
import { useListView, usePalette } from "~/state/ui";
import { useSavedViews } from "~/state/views";
import { activeFilterCount } from "./boardFilters.logic";
import {
  useBoardFilterParams,
  useBoardFilters,
  useEpicFilter,
  useLabelFilter,
  useProjectFilter,
  useResetFilters,
  useSelectedTaskId,
  useSetEpicFilter,
  useSetLabelFilter,
} from "./boardNavigation";
import { FilterMenu } from "./FilterMenu";

/**
 * The board's top bar (52px; 40px under the desktop title bar): title, filters, the List / Board switch and the palette
 * hint. Memoized: the board around it renders on every change to a task. A phone has its own (PhoneHeader).
 */
export const BoardHeader = memo(function BoardHeader({ scopedProjects }: { scopedProjects: ReadonlyArray<Project> }) {
  const { isMobile, open } = useSidebar();
  const paletteShortcut = useShortcutLabel("palette.open");
  const selectedLabels = useLabelFilter();
  const setLabelFilter = useSetLabelFilter();
  const inList = useTasksView() === "list";
  // The sidebar's trigger, and Resume while Sail is paused, take the room New task would stay on in.
  const sailPaused = useSailStatus()?.paused === true;
  const crowded = !open || sailPaused;
  // With the task panel closed this header reaches the window's right edge and the native controls.
  const atRightEdge = useSelectedTaskId() === null;

  return (
    <header
      className={cn(
        "@container/topbar drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 ps-(--workspace-gutter-start) pe-(--workspace-gutter-end)",
        atRightEdge && "wco:pe-(--workspace-native-controls-inset)",
      )}
    >
      {isMobile || !open ? (
        <SidebarTrigger data-vt-left variant="ghost-muted" size="icon-sm" aria-label="Toggle sidebar" />
      ) : null}
      {/* A long board name gives way before the filters beside it do, down to its dot and arrows. */}
      <h1 data-vt-left className="flex min-w-10 shrink-[999] text-sm font-medium">
        <BoardSwitcher />
      </h1>
      {/* One snapshot for the filter chips, which move with the board's left edge as the sidebar slides.
          With no room for a whole pill the Filter button's highlight says it alone. */}
      <div
        data-vt-left
        className="flex min-w-0 items-center gap-2 @max-2xl/topbar:overflow-hidden @max-[22rem]/topbar:hidden"
      >
        <FiltersActive />
        {/* No room for these on a phone or beside an open task: the pill counts them, and the menu lists them. */}
        <div className="contents @max-2xl/topbar:hidden">
          {/* The list has a heading for it. */}
          {inList ? null : <ActiveEpicFilter />}
          <ActiveLabelFilters selected={selectedLabels} onChange={(labels) => void setLabelFilter(labels)} />
        </div>
      </div>
      <div data-vt-move className="ms-auto flex shrink-0 items-center gap-1.5">
        {/* What gives way as an open task takes the room, the least needed first. Closing the task brings it back. */}
        <div className="contents @max-2xs/topbar:hidden">
          <ViewSwitch />
        </div>
        <EditingControls hideWhenArchived>
          <div className="contents @max-[45rem]/topbar:hidden">
            <SetUpButton />
          </div>
          <div className={cn("contents", crowded ? "@max-xs/topbar:hidden" : "@max-[14rem]/topbar:hidden")}>
            <NewTaskButton />
          </div>
          <PauseSailButton />
        </EditingControls>
        <NotificationsBell />
        <div className="contents @max-sm/topbar:hidden">
          <RowHeightToggle />
        </div>
        <FilterMenu scopedProjects={scopedProjects} />
        <Button variant="outline" size="xs" onClick={() => usePalette.getState().openPalette()}>
          <SearchIcon />
          <span className="text-muted-foreground max-sm:sr-only @max-md/topbar:sr-only">Search</span>
          {paletteShortcut ? (
            <KbdGroup className="max-sm:hidden @max-md/topbar:hidden">
              <Kbd>{paletteShortcut}</Kbd>
            </KbdGroup>
          ) : null}
        </Button>
      </div>
    </header>
  );
});

function NewTaskButton() {
  const projectFilter = useProjectFilter();
  const shortcut = useShortcutLabel("idea.new");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label="New task"
            onClick={() => usePalette.getState().openPalette(newTaskIntent(projectFilter))}
          />
        }
      >
        <SquarePenIcon />
      </TooltipTrigger>
      <TooltipPopup>{shortcut ? `New task (${shortcut})` : "New task"}</TooltipPopup>
    </Tooltip>
  );
}

/** The list's shorter rows, on or off. Nothing on the board. */
function RowHeightToggle() {
  const compact = useListView((s) => s.compact);
  const setCompact = useListView((s) => s.setCompact);
  if (useTasksView() !== "list") return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant={compact ? "secondary" : "ghost-muted"}
            size="icon-sm"
            aria-label="Compact rows"
            aria-pressed={compact}
            onClick={() => setCompact(!compact)}
          />
        }
      >
        <Rows3Icon />
      </TooltipTrigger>
      <TooltipPopup>{compact ? "Usual rows" : "Compact rows"}</TooltipPopup>
    </Tooltip>
  );
}

/** "Filters active": how many filters are on (or the saved view they match), with a one-click reset. */
export function FiltersActive() {
  const filters = useBoardFilters();
  const params = useBoardFilterParams();
  const views = useSavedViews();
  const reset = useResetFilters();
  const count = activeFilterCount(filters);
  if (count === 0) return null;
  const view = activeView(views, params);
  return (
    <span
      role="status"
      className="inline-flex h-6 max-w-64 min-w-0 shrink-0 items-center gap-1.5 rounded-md border border-primary/30 bg-primary/8 ps-1.5 pe-0.5 text-xs text-foreground/80 @max-2xl/topbar:max-w-24 @max-2xl/topbar:shrink"
    >
      {view ? (
        <BookmarkIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
      ) : (
        <ListFilterIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
      )}
      <span className={view ? "min-w-0 truncate" : "shrink-0"}>
        {view ? (
          view.name
        ) : (
          <>
            {count}
            {/* A phone's header, or one beside an open task, has room for the number only. */}
            <span className="@max-2xl/topbar:sr-only"> {count === 1 ? "filter" : "filters"} active</span>
          </>
        )}
      </span>
      <Button variant="ghost-muted" size="icon-micro" aria-label="Reset filters" onClick={() => void reset()}>
        <XIcon />
      </Button>
    </span>
  );
}

/** The `?epic=` filter as a removable chip; nothing when it names no epic on the board. */
export function ActiveEpicFilter() {
  const epicId = useEpicFilter();
  const setEpicFilter = useSetEpicFilter();
  const epic = useBoardTask(epicId);
  if (epic?.kind !== "epic") return null;
  return (
    <span className="inline-flex h-6 max-w-64 min-w-0 shrink-0 items-center gap-1.5 rounded-md border border-border/60 bg-card/40 ps-1.5 pe-0.5 text-xs text-foreground/80">
      <GroupIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 tabular-nums text-muted-foreground">{taskLabel(epic)}</span>
      <span className="min-w-0 truncate">{epic.title}</span>
      <Button
        variant="ghost-muted"
        size="icon-micro"
        aria-label={`Stop filtering to epic ${taskLabel(epic)}`}
        onClick={() => void setEpicFilter(null)}
      >
        <XIcon />
      </Button>
    </span>
  );
}

/** Selected label filters as removable chips beside the title. */
export function ActiveLabelFilters({
  selected,
  onChange,
}: {
  selected: ReadonlyArray<string>;
  onChange: (labels: string[]) => void;
}) {
  const colors = useLabelColors();
  if (selected.length === 0) return null;
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-hidden" aria-label="Label filters">
      {selected.map((label) => (
        <LabelChip
          key={label}
          label={label}
          colors={colors}
          size="default"
          onRemove={() => onChange(selected.filter((l) => l !== label))}
        />
      ))}
    </div>
  );
}
