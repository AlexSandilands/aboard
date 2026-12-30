// Adapted from T3 Code (apps/web/src/components/settings/SettingsGroup.tsx, settingsLayout.tsx), MIT — see NOTICE.
import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { cn } from "~/lib/utils";

/** The card that holds a group of rows, with a line between each. Settings, Sail and the task panel use it. */
export function CardGroup({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "relative overflow-visible rounded-xl border border-border/60 bg-card-faint-40 text-foreground shadow-xs/5 [&>*+*]:border-t [&>*+*]:border-border/50 [&>[data-slot=settings-row]]:rounded-none",
        className,
      )}
    />
  );
}

/** The muted heading above a card: an optional status before the title, an optional action at the end. */
export function CardHeading({
  title,
  status,
  headerAction,
}: {
  title: string;
  /** Shown before the title, e.g. a StatusDot. */
  status?: ReactNode;
  headerAction?: ReactNode;
}) {
  return (
    <div className="flex min-h-7 items-start justify-between gap-4 px-3 sm:px-4">
      <h2 className="flex min-h-7 items-center gap-2 text-sm font-normal text-foreground/70">
        {status}
        {title}
      </h2>
      <div className="flex min-h-7 min-w-7 items-center justify-end">{headerAction}</div>
    </div>
  );
}
