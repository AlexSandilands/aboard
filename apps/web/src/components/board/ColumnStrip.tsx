import { TASK_STATUSES, type AttentionReason, type TaskStatus } from "@repo/contracts";
import { useDndContext } from "@dnd-kit/core";
import { useEffectEvent, useLayoutEffect, type MouseEvent } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { AttentionIcon } from "./attention";
import { stripLabel } from "./columnStrips.logic";
import { useOpenColumn, useStrips } from "./useColumnStrips";

type Severity = AttentionReason["severity"] | null;

/** Whether a click came from Enter or Space: a pointer's click counts its presses. */
export const byKeyboard = (event: MouseEvent) => event.detail === 0;

/** A strip's place in the column header row: the column's name over its count, as one button that opens it. */
export function StripHeader({
  status,
  label,
  count,
  attention,
}: {
  status: TaskStatus;
  label: string;
  count: number;
  attention: Severity;
}) {
  const openColumn = useOpenColumn();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-strip-toggle
            aria-expanded={false}
            aria-label={stripLabel(label, count, attention)}
            className="flex h-8 w-full cursor-pointer flex-col items-center justify-center rounded-md text-2xs leading-3.5 font-medium text-muted-foreground outline-none hover:bg-accent/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => openColumn(status, { focus: byKeyboard(event) })}
          />
        }
      >
        <span className="max-w-full truncate">{label}</span>
        <span className="flex items-center gap-0.5 tabular-nums text-muted-foreground/60">
          {attention ? <AttentionIcon severity={attention} className="size-2.5" /> : null}
          {count}
        </span>
      </TooltipTrigger>
      <TooltipPopup>Open {label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * A strip in one row of the board, filling its cell. Out of the tab order: the button in the header opens the same
 * column, and a board of many rows would put a stop in every one.
 */
export function StripCell({
  status,
  cell,
  count,
  attention,
}: {
  status: TaskStatus;
  /** The cell's key, which the dependency lines find it by. */
  cell: string;
  count: number;
  attention: Severity;
}) {
  const openColumn = useOpenColumn();
  const label = TASK_STATUSES.find((s) => s.value === status)!.label;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={stripLabel(label, count, attention)}
      className="flex w-full flex-1 cursor-pointer flex-col items-center rounded-xl bg-muted/30 text-2xs tabular-nums text-muted-foreground outline-none hover:bg-accent/40 hover:text-foreground"
      onClick={(event) => openColumn(status, { at: event.currentTarget })}
    >
      {/* Where a dependency line to a card in here ends: the whole strip can be far taller than the window. */}
      <span data-strip-face={cell} className="flex h-9 w-full shrink-0 items-center justify-center gap-0.5">
        {attention ? <AttentionIcon severity={attention} className="size-3" /> : null}
        {count > 0 ? count : null}
      </span>
    </button>
  );
}

/**
 * Measures every drop target again when a strip opens under a dragged card. dnd-kit only does for the ones that
 * changed size, and the columns beside them have moved.
 */
export function MeasureOnStripChange() {
  const strips = useStrips();
  const dnd = useDndContext();
  const measure = useEffectEvent(() => {
    if (dnd.active) dnd.measureDroppableContainers([...dnd.droppableContainers.keys()]);
  });
  useLayoutEffect(() => {
    measure();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a change of the strips is what moves the columns
  }, [strips]);
  return null;
}
