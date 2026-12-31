import type { TaskSummary } from "@repo/contracts";
import { useLayoutEffect, useRef, useState } from "react";
import { canStartT3Thread, showHandoffActions } from "~/components/handoff/handoff.logic";
import { HandoffMenu } from "~/components/handoff/HandoffActions";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { WorkingTile } from "~/components/sessions/WorkingTile";
import { isLinkWorking } from "./agentWorking.logic";
import { useBoardContext } from "./BoardContext";
import {
  activityLinks,
  chipsWidthRem,
  EPIC_CHIP_GAP_REM,
  EPIC_CHIP_REM,
  fittingChips,
  isWaiting,
} from "./cardLinks.logic";
import { chipClassName, SessionChip, ThreadButton } from "./CardLinks";
import { useOfflineMachines } from "./useAgentWorking";

/**
 * The links line of an epic's band header and Done card: the epic's threads and sessions (to jump back to the one
 * orchestrating it) and the start button. An epic's own PR (its delivery branch's) is merged by the user, not from
 * its header, so it isn't here.
 */
export function EpicActions({ epic }: { epic: TaskSummary }) {
  const { t3, settings, projects } = useBoardContext();
  const handoff = showHandoffActions(epic);
  const startT3 =
    handoff &&
    canStartT3Thread(
      epic,
      projects.find((p) => p.id === epic.projectId),
      t3,
      settings,
    );
  return (
    <>
      <EpicLinks epic={epic} />
      {handoff ? (
        <EditingControls>
          <HandoffMenu task={epic} variant="card" canStartT3={startT3} />
        </EditingControls>
      ) : null}
    </>
  );
}

/**
 * As many of the epic's threads and sessions as fit, and a "+N" that lists the rest. The row asks for the width of
 * all of them and gives way down to one place, so the header's title and count keep theirs.
 */
function EpicLinks({ epic }: { epic: TaskSummary }) {
  const { t3, settings } = useBoardContext();
  const offline = useOfflineMachines();
  const links = activityLinks(epic.links);
  const total = links.length;
  const row = useRef<HTMLDivElement>(null);
  const [widthRem, setWidthRem] = useState(EPIC_CHIP_REM);
  const present = total > 0;
  useLayoutEffect(() => {
    const el = row.current;
    if (!present || !el) return;
    const measure = () =>
      setWidthRem(el.getBoundingClientRect().width / parseFloat(getComputedStyle(document.documentElement).fontSize));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [present]);
  if (!present) return null;

  const fitting = fittingChips(total, widthRem);
  const hidden = links.slice(fitting);
  const hiddenWaiting = hidden.some(isWaiting);
  const hiddenWorking = hidden.some((link) => isLinkWorking(link, offline));
  const chipStyle = "w-full justify-center";
  return (
    <div
      ref={row}
      className="flex items-center justify-end"
      style={{
        // Fixed by the number of links and not by what is drawn, so measuring it can't change it.
        // It shrinks long before the badge does (by so much that the badge loses no sub-pixel, which would cut its text).
        flex: `0 1000000 ${chipsWidthRem(total)}rem`,
        minWidth: `${EPIC_CHIP_REM}rem`,
        gap: `${EPIC_CHIP_GAP_REM}rem`,
      }}
    >
      {links.slice(0, fitting).map((link) => (
        <span key={link.id} className="flex shrink-0" style={{ width: `${EPIC_CHIP_REM}rem` }}>
          {link.kind === "t3_thread" ? (
            <ThreadButton link={link} t3={t3} settings={settings} className={chipStyle} />
          ) : (
            <SessionChip taskId={epic.id} link={link} className={chipStyle} />
          )}
        </span>
      ))}
      {hidden.length ? (
        <Popover>
          <PopoverTrigger
            aria-label={`${hidden.length} ${fitting ? "more " : ""}${hidden.length === 1 ? "session" : "sessions"}${hiddenWaiting ? ", waiting for you" : ""}${hiddenWorking ? ", working" : ""}`}
            className={cn(
              chipClassName,
              "cursor-pointer justify-center tabular-nums data-popup-open:bg-accent",
              // The tile and the dot fill the chip.
              hiddenWorking && "gap-0.5 px-0",
            )}
            style={{ width: `${EPIC_CHIP_REM}rem` }}
          >
            {hiddenWorking ? <WorkingTile>+{hidden.length}</WorkingTile> : <>+{hidden.length}</>}
            {hiddenWaiting ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" /> : null}
          </PopoverTrigger>
          <PopoverPopup align="end" width="md" padding="none">
            <ul className="flex flex-col p-1">
              {hidden.map((link) => (
                <li key={link.id}>
                  {link.kind === "t3_thread" ? (
                    <ThreadButton link={link} t3={t3} settings={settings} row />
                  ) : (
                    <SessionChip taskId={epic.id} link={link} row />
                  )}
                </li>
              ))}
            </ul>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
