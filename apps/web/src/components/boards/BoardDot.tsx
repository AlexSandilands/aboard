import { labelStyle } from "~/components/labels/labels.logic";
import { cn } from "~/lib/utils";

/** A board's colour, beside its name. */
export function BoardDot({ color, className }: { color: number; className?: string }) {
  return (
    <span
      aria-hidden
      style={labelStyle(color)}
      className={cn("inline-block size-2.5 shrink-0 rounded-full bg-(--label)", className)}
    />
  );
}
