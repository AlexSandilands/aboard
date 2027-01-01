import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { CardGroup } from "~/components/shared/CardGroup";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { useNeedsYouFold, useSettingsNav } from "~/state/ui";
import { needsYouLine, type NeedsYouCounts } from "./sail.logic";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

const TARGET = "sail.automations.needs-you" satisfies SettingId;

/** What only the user can sort out, folded to one line that says what is in it. It stays as it was left. */
export function NeedsYouCard({ counts, children }: { counts: NeedsYouCounts; children: ReactNode }) {
  const { open, setOpen } = useNeedsYouFold();
  // A link or a search result for it opens it, and so does each one after it was folded again.
  const target = useSettingsNav((s) => s.scrollTarget);
  const [followed, setFollowed] = useState<number | null>(null);
  const [linked, setLinked] = useState(false);
  if (target && target.nonce !== followed) {
    setFollowed(target.nonce);
    if (target.id === TARGET) setLinked(true);
  }
  const shown = open || linked;
  const { problems, approvals, suggestions } = counts;
  return (
    <CardGroup id={TARGET} className="scroll-mt-4 overflow-hidden">
      <button
        type="button"
        aria-expanded={shown}
        onClick={() => {
          setLinked(false);
          setOpen(!shown);
        }}
        className={cn(
          "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-start transition-colors outline-none hover:bg-muted/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4",
          shown && "bg-accent/40",
        )}
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            shown && "rotate-90",
          )}
        />
        <span className="shrink-0 text-sm font-medium text-foreground">Needs you</span>
        <Badge variant={problems > 0 ? "warning" : "info"} size="sm" className="shrink-0 tabular-nums">
          {problems + approvals + suggestions}
        </Badge>
        <span className="min-w-0 truncate text-xs text-muted-foreground">{needsYouLine(counts)}</span>
      </button>
      {shown ? children : null}
    </CardGroup>
  );
}
