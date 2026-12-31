import { Rows3Icon, SearchIcon, SquarePenIcon } from "lucide-react";
import { memo } from "react";
import { BoardSwitcher } from "~/components/boards/BoardSwitcher";
import { newTaskIntent } from "~/components/command/newTask.logic";
import { FilterControl } from "~/components/filter/FilterControl";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { useShortcutLabel } from "~/components/layout/useKeybindings";
import { useTasksView } from "~/components/list/useTasksView";
import { ViewSwitch } from "~/components/list/ViewSwitch";
import { NotificationsBell } from "~/components/notifications/NotificationsBell";
import { PauseSailButton } from "~/components/sail/PauseSailButton";
import { SetUpButton } from "~/components/setup/SetUpButton";
import { Button } from "~/components/ui/button";
import { Kbd, KbdGroup } from "~/components/ui/kbd";
import { SidebarSizeButton } from "~/components/sidebar/SidebarSizeButton";
import { useSidebar } from "~/components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useFilterPanel, useListView, usePalette } from "~/state/ui";
import { useAppliedProjectFilter, useSelectedTaskId } from "./boardNavigation";

/**
 * The board's top bar (52px; 40px under the desktop title bar): title, the filter button, the List / Board switch and the palette
 * hint. Memoized: the board around it renders on every change to a task. A phone has its own (PhoneHeader).
 */
export const BoardHeader = memo(function BoardHeader() {
  const { isMobile, open } = useSidebar();
  const paletteShortcut = useShortcutLabel("palette.open");
  const filtering = useFilterPanel((s) => s.open);
  // With the task panel closed this header reaches the window's right edge and the native controls.
  const atRightEdge = useSelectedTaskId() === null;

  return (
    <header
      className={cn(
        "@container/topbar relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 ps-[max(var(--workspace-gutter-start),var(--workspace-native-controls-lead))] pe-(--workspace-gutter-end)",
        // The filter panel hangs over the board's own sticky headings. A press on a drag region never reaches the page,
        // and one beside the field has to close it.
        filtering ? "z-40" : "drag-region",
        atRightEdge &&
          "wco:pe-(--workspace-native-controls-inset) wco:[--filter-field-end:var(--workspace-native-controls-inset)]",
      )}
    >
      {isMobile || !open ? <SidebarSizeButton /> : null}
      {/* A long board name gives way before the buttons do, down to its dot and arrows. */}
      <h1 data-vt-left className="flex min-w-10 shrink-[999] text-sm font-medium">
        <BoardSwitcher />
      </h1>
      <FilterControl />
      <div data-vt-move className="flex shrink-0 items-center gap-1.5">
        {/* What gives way as an open task takes the room, the least needed first. Closing the task brings it back. */}
        <div className="contents @max-2xs/topbar:hidden">
          <ViewSwitch />
        </div>
        <EditingControls hideWhenArchived>
          <div className="contents @max-[45rem]/topbar:hidden">
            <SetUpButton />
          </div>
          {/* With the sidebar hidden its trigger is in the bar, and there is less room to stay on in. */}
          <div className={cn("contents", open ? "@max-[14rem]/topbar:hidden" : "@max-xs/topbar:hidden")}>
            <NewTaskButton />
          </div>
          <PauseSailButton />
        </EditingControls>
        <NotificationsBell />
        <div className="contents @max-sm/topbar:hidden">
          <RowHeightToggle />
        </div>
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
  const projectFilter = useAppliedProjectFilter();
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
