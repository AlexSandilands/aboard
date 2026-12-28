// Adapted from T3 Code (apps/web/src/components/chat/ThreadDetailsSection.tsx), MIT — see NOTICE.
import type { AttentionReason } from "@repo/contracts";
import { ChevronRightIcon } from "lucide-react";
import { createContext, useContext, useId, type ReactNode } from "react";

import { AttentionIcon } from "~/components/board/attention";
import { CardGroup } from "~/components/shared/CardGroup";
import { FLAG_TONE } from "~/components/shared/OneRow";
import { cn } from "~/lib/utils";

/** What a section needs from its place on the page (TaskPage): whether it is open, and what it says while it isn't. */
export interface SectionFrame {
  /** A folded row of a group's card, or a heading over a card of its own. */
  look: "row" | "card";
  expanded: boolean;
  onToggle: () => void;
  /** The one line a folded section says in place of its content. */
  summary: string;
  /** The task's warning for this section, set only while it is folded (open, the content shows it). */
  attention: AttentionReason | null;
}

const OPEN_FRAME: SectionFrame = { look: "card", expanded: true, onToggle: () => {}, summary: "", attention: null };

export const SectionFrameContext = createContext<SectionFrame>(OPEN_FRAME);

/**
 * A titled section of the task's page; the title folds it. As a `card` it is a muted heading over a card of its own.
 * As a `row` it is one line of a group's card, its name on the left and how it stands on the right edge, and open it
 * keeps that line as a tinted header that stays in view over its content. `summary` is a richer version of the
 * frame's one line (chips, buttons), whose controls work on their own; `actions` show while it is open.
 */
export function TaskSection({
  title,
  actions,
  summary: richSummary,
  children,
}: {
  title: string;
  actions?: ReactNode;
  summary?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  const frame = useContext(SectionFrameContext);
  const summary = frame.expanded ? null : richSummary || null;
  const { expanded, attention, onToggle, look } = frame;
  const chevron = (
    <ChevronRightIcon
      aria-hidden
      className={cn(
        "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
        expanded && "rotate-90",
      )}
    />
  );
  if (look === "card") {
    return (
      <section aria-labelledby={headingId} className="space-y-2.5">
        <div className="flex min-h-7 items-center justify-between gap-4 px-3 sm:px-4">
          <h3 className="flex min-w-0">
            <button
              type="button"
              id={headingId}
              aria-expanded={expanded}
              onClick={onToggle}
              title={attention?.message}
              className="group/heading flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md text-start text-sm font-normal text-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="shrink-0">{title}</span>
              <span
                className={cn(
                  "flex",
                  expanded && "opacity-0 group-hover/heading:opacity-100 group-focus-visible/heading:opacity-100",
                )}
              >
                {chevron}
              </span>
              {attention ? (
                <>
                  <AttentionIcon severity={attention.severity} className={FLAG_TONE[attention.severity]} />
                  <span className="sr-only">{attention.message}</span>
                </>
              ) : null}
              {expanded || summary ? null : (
                <span className="min-w-0 truncate text-xs text-muted-foreground">{frame.summary}</span>
              )}
            </button>
          </h3>
          <div
            className={cn(
              "flex min-h-7 min-w-0 items-center justify-end gap-1.5 overflow-hidden",
              expanded && "-me-1.75",
            )}
          >
            {expanded ? actions : summary}
          </div>
        </div>
        {expanded ? <CardGroup>{children}</CardGroup> : null}
      </section>
    );
  }
  // Folded, a section is a row like those inside one: its name on the left, how it stands on the right edge.
  const state = expanded ? null : (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-xs",
        attention ? FLAG_TONE[attention.severity] : "text-muted-foreground",
      )}
    >
      {attention ? <AttentionIcon severity={attention.severity} className="text-current" /> : null}
      {summary || <span className="min-w-0 truncate">{frame.summary}</span>}
    </span>
  );
  return (
    <section aria-labelledby={headingId}>
      <div
        className={cn(
          "relative flex min-w-0 items-center justify-between gap-3 px-3 sm:px-4",
          // Opaque, since the section's own content goes under it while it is read.
          expanded && "sticky top-0 z-10 bg-[color-mix(in_srgb,var(--foreground)_5%,var(--background))]",
        )}
      >
        <h3 className="flex shrink-0">
          <button
            type="button"
            id={headingId}
            aria-expanded={expanded}
            aria-describedby={expanded ? undefined : `${headingId}-state`}
            onClick={onToggle}
            title={attention?.message}
            className="flex min-h-11 cursor-pointer items-center gap-2 text-start outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {chevron}
            <span className={cn("text-sm text-foreground", expanded ? "font-semibold" : "font-medium")}>{title}</span>
          </button>
        </h3>
        {state ? (
          <div
            id={`${headingId}-state`}
            className="pointer-events-none relative flex min-w-0 justify-end overflow-hidden py-1 [&_:is(a,button)]:pointer-events-auto"
          >
            {state}
          </div>
        ) : actions ? (
          // A step brighter than muted, which the tint behind it would take under 4.5:1 in some light themes.
          <div className="relative -me-1.5 flex min-w-0 shrink-0 items-center justify-end gap-0.5 [&_:is(button,span):not(:hover)]:text-foreground/70">
            {actions}
          </div>
        ) : null}
      </div>
      {expanded ? <div className="px-3 pt-2 pb-4 sm:px-4">{children}</div> : null}
    </section>
  );
}
