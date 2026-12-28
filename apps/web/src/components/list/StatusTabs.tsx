import type { AttentionReason } from "@repo/contracts";
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { cn } from "~/lib/utils";
import { tabAfterKey } from "./list.logic";

export interface StatusTab<Id extends string> {
  id: Id;
  label: string;
  count: number;
  /** What its tasks need the user for, at worst (`attentionDot`). */
  dot: AttentionReason["severity"] | null;
}

/**
 * The statuses as tabs over the list, each with its count and a dot when something in it needs the user. The tab that is
 * on keeps to the middle where they don't all fit. `panelId` names each tab's panel; a computer's tabs share one.
 */
export function StatusTabs<Id extends string>({
  tabs,
  active,
  onPick,
  panelId,
  className,
}: {
  tabs: ReadonlyArray<StatusTab<Id>>;
  active: Id;
  onPick: (id: Id) => void;
  panelId: (id: Id) => string;
  className?: string;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const drawn = useRef(false);
  useLayoutEffect(() => {
    const strip = bar.current;
    const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip || !tab) return;
    const smooth = drawn.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    drawn.current = true;
    // Not scrollIntoView, which would scroll what the strip is in as well.
    strip.scrollTo({
      left: tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2,
      behavior: smooth ? "smooth" : "instant",
    });
  }, [active]);
  const onKeyDown = (event: KeyboardEvent) => {
    const next = tabAfterKey(
      tabs.map((tab) => tab.id),
      active,
      event.key,
    );
    if (next === null) return;
    event.preventDefault();
    onPick(next);
    bar.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus({ preventScroll: true });
  };
  return (
    <div
      ref={bar}
      role="tablist"
      aria-label="Status"
      className={cn(
        "relative flex shrink-0 overflow-x-auto overscroll-x-contain border-b border-border/65 [scrollbar-width:none]",
        className,
      )}
    >
      {tabs.map(({ id, label, count, dot }) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`list-tab-${id}`}
          data-tab={id}
          aria-selected={id === active}
          aria-controls={panelId(id)}
          tabIndex={id === active ? 0 : -1}
          onClick={() => onPick(id)}
          onKeyDown={onKeyDown}
          className="relative flex shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-sm whitespace-nowrap text-muted-foreground outline-none after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-selected:text-foreground aria-selected:after:bg-primary max-md:text-base"
        >
          {label}
          <span className="tabular-nums opacity-80">{count}</span>
          {dot ? (
            <span className={cn("size-1.5 rounded-full", dot === "error" ? "bg-error" : "bg-warning")}>
              <span className="sr-only">Something needs you</span>
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
