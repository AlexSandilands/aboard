import { CheckIcon, MinusIcon } from "lucide-react";
import type { MouseEvent } from "react";
import { cn } from "~/lib/utils";
import type { PickedShare } from "./boardSelection.logic";
import { linkHandlers } from "./CardLinks";

/**
 * What a picked row and a picked card look like: one flat tint, so picked rows that touch read as one block. Over the
 * open task's own colour it is a layer, so that one still stands out. The `light:` borders take over from an attention
 * card's own.
 */
export const PICKED_ROW = "border-primary/19 bg-primary/13 hover:bg-primary/18";
export const PICKED_OPEN_ROW = "border-primary/19 bg-sidebar-row-selected bg-linear-to-b from-primary/15 to-primary/15";
export const PICKED_CARD = "border-primary/42 light:border-primary/42 bg-primary/14 hover:bg-primary/19 ring-0";
export const PICKED_OPEN_CARD =
  "border-primary light:border-primary bg-sidebar-row-selected bg-linear-to-b from-primary/15 to-primary/15 ring-0";

/** The box itself, without a control around it: a square, or on a phone a circle. */
export function PickMark({ share, className }: { share: PickedShare; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4.5px] border-[1.5px]",
        share === "none"
          ? "border-muted-foreground/75 group-hover/box:border-primary"
          : "border-primary bg-primary text-primary-foreground",
        className,
      )}
    >
      {share === "all" ? <CheckIcon className="size-3" strokeWidth={3.5} /> : null}
      {share === "some" ? <MinusIcon className="size-3" strokeWidth={3.5} /> : null}
    </span>
  );
}

/** A tick box for a row, or for all of a section. Its clicks are its own: they don't open the row or fold the section. */
export function PickBox({
  share,
  label,
  onPick,
  tabIndex,
  className,
  markClassName,
}: {
  share: PickedShare;
  label: string;
  onPick: (event: MouseEvent<HTMLButtonElement>) => void;
  tabIndex?: number;
  className?: string;
  markClassName?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={share === "some" ? "mixed" : share === "all"}
      aria-label={label}
      tabIndex={tabIndex}
      {...linkHandlers}
      onClick={(event) => {
        event.stopPropagation();
        onPick(event);
      }}
      className={cn(
        "group/box flex cursor-pointer items-center outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        className,
      )}
    >
      <PickMark share={share} className={markClassName} />
    </button>
  );
}
