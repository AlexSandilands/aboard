import { ChevronsDownUpIcon, ChevronsUpDownIcon, PanelTopIcon, RotateCcwIcon } from "lucide-react";
import { useId, useRef } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useTaskPanelPrefs } from "~/state/ui";
import type { SectionLayout } from "./pageLayout.logic";
import type { TaskPanelLayout } from "./sections.logic";
import { SectionsList } from "./SectionsList";

/** Top-bar popover to lay the page out: move, show and hide its cards, groups and sections, and fold or open them all. */
export function SectionsMenu({ layout = "panel" }: { layout?: TaskPanelLayout }) {
  const setAllCollapsed = useTaskPanelPrefs((s) => s.setAllSectionsCollapsed);
  const reset = useTaskPanelPrefs((s) => s.resetSections);
  const inWindow = layout === "window";
  const beforeRef = useRef<SectionLayout | null>(null);
  return (
    <Popover
      // Escape during a drag cancels the drag, which listens at the document, and closes nothing.
      onOpenChange={(open, details) => {
        if (open || !beforeRef.current) return;
        details.cancel();
        details.allowPropagation();
        details.event.preventDefault();
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={<PopoverTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Customize sections" />} />}
        >
          <PanelTopIcon />
        </TooltipTrigger>
        <TooltipPopup side="bottom">Customize sections</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" width="sm" padding="compact">
        <div className="flex flex-col gap-2">
          <SectionsList inWindow={inWindow} beforeRef={beforeRef} />
          <SideNavRow />
          <div className="flex flex-wrap items-center gap-1 border-t border-border/65 pt-2">
            <Button variant="ghost" size="xs" onClick={() => setAllCollapsed(true)}>
              <ChevronsDownUpIcon />
              Collapse all
            </Button>
            <Button variant="ghost" size="xs" onClick={() => setAllCollapsed(false)}>
              <ChevronsUpDownIcon />
              Expand all
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="ms-auto"
              aria-label="Reset sections"
              title={`Reset: default order${inWindow ? " and columns" : ""}, all shown, groups folded`}
              onClick={reset}
            >
              <RotateCcwIcon />
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** The switch for the strip of section icons beside the details (TaskSectionNav), in the panel and the window alike. */
function SideNavRow() {
  const shown = useTaskPanelPrefs((s) => s.showSideNav);
  const setShown = useTaskPanelPrefs((s) => s.setShowSideNav);
  const labelId = useId();
  return (
    <div className="flex h-8 items-center gap-1.5 border-t border-border/65 ps-1 pe-1 pt-2 text-xs">
      <span id={labelId} className="min-w-0 flex-1 truncate">
        Show side nav
      </span>
      <Switch size="sm" aria-labelledby={labelId} checked={shown} onCheckedChange={setShown} />
    </div>
  );
}
