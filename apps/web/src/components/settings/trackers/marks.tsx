import { ChevronRightIcon, TicketIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";

const GITHUB_MARK =
  "M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2 0 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8 0 3.2.9.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1 .9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3";

/** The mark of GitHub or of an issue tracker, in the list and above its settings. */
export function SourceTile({ kind, large = false }: { kind: "github" | "tracker"; large?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg",
        large ? "size-10" : "size-7",
        kind === "github"
          ? "bg-foreground/8 text-foreground dark:bg-foreground/12"
          : "bg-info/12 text-info-foreground dark:bg-info/20",
      )}
    >
      {kind === "github" ? (
        <svg viewBox="0 0 24 24" fill="currentColor" className={large ? "size-5" : "size-4"}>
          <path d={GITHUB_MARK} />
        </svg>
      ) : (
        <TicketIcon className={large ? "size-5" : "size-4"} />
      )}
    </span>
  );
}

/** Rows few people need, folded away with a few words on what they are. It unfolds on a board that takes no edits too. */
export function Advanced({ summary, children }: { summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="px-3 sm:px-4">
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        className="rounded-xl border border-border/60 bg-card-faint-40 shadow-xs/5"
      >
        <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-3 text-left outline-none hover:bg-muted/25 focus-visible:ring-2 focus-visible:ring-ring sm:px-4">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <span className="text-sm text-foreground">Advanced</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <EditingControls className="border-t border-border/50 [&>*+*]:border-t [&>*+*]:border-border/50">
            {children}
          </EditingControls>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
