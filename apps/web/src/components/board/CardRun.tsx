import type { CSSProperties, FocusEvent, ReactNode } from "react";
import { cn } from "~/lib/utils";

/** Keyboard focus scrolls a run to a chip that was left off it; the ones that fit come back after. */
const scrollBack = (event: FocusEvent<HTMLElement>) => {
  event.currentTarget.scrollTop = 0;
};

/** Chips in one line that leaves off the last ones it has no room for (`.card-run` in index.css). */
export function CardRun({
  className,
  style,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <span className={cn("card-run", className)} style={style} onBlur={scrollBack}>
      {children}
    </span>
  );
}
