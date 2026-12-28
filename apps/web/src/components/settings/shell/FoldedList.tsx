import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { ScrollArea } from "~/components/ui/scroll-area";
import type { FoldedGroup } from "./foldedList.logic";

/**
 * A list that can be long, in a window: how many as a line, what holds for all of them said once, and the rows one click
 * away in a box that scrolls by itself, so the window's buttons stay where they are.
 */
export function FoldedList({
  label,
  about,
  explanation,
  groups,
  defaultOpen = false,
}: {
  /** The line, with the count in it. */
  label: string;
  /** What the line counts, for a screen reader, where only the text around it says so. */
  about?: string;
  /** Said once for every row, folded or not. */
  explanation?: ReactNode;
  groups: readonly FoldedGroup[];
  /** For a list that must be read, such as what stands in the way. */
  defaultOpen?: boolean;
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} className="flex min-w-0 flex-col text-xs text-foreground">
      <CollapsibleTrigger className="group flex max-w-full items-start gap-1 self-start rounded-sm text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon
          aria-hidden
          className="mt-px size-3.5 shrink-0 opacity-70 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        <span className="min-w-0 wrap-anywhere">
          {label}
          {about ? <span className="sr-only">: {about}</span> : null}
        </span>
      </CollapsibleTrigger>
      {explanation ? <p className="ps-4.5 text-muted-foreground">{explanation}</p> : null}
      <CollapsiblePanel>
        <div className="pt-1.5">
          <ScrollArea
            scrollFade
            chainVerticalScroll
            className="h-auto max-h-52 rounded-md border border-foreground/10 bg-background/50 text-foreground"
          >
            {groups.map(({ heading, rows }, i) => (
              // oxlint-disable-next-line react/no-array-index-key -- the groups and rows are fixed, and two can say the same
              <div key={i} className="not-first:border-t not-first:border-border/50">
                {heading ? <p className="px-2.5 pt-2 font-medium wrap-anywhere">{heading}</p> : null}
                <ul aria-label={heading ?? label} className="py-1">
                  {rows.map((row, j) => (
                    // oxlint-disable-next-line react/no-array-index-key -- as above
                    <li key={j} className="flex items-baseline gap-2 px-2.5 py-0.5">
                      {row.number ? (
                        <span className="shrink-0 text-muted-foreground tabular-nums">{row.number}</span>
                      ) : null}
                      <span className="min-w-0 flex-1 wrap-anywhere">{row.title}</span>
                      {row.detail ? (
                        <span className="max-w-2/5 shrink-0 text-end wrap-anywhere text-muted-foreground">
                          {row.detail}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </ScrollArea>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
