import type { CommandRun } from "@repo/contracts";
import { TerminalIcon } from "lucide-react";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useDialogs } from "~/state/ui";
import { askedBy, askTitle } from "./commandAsks.logic";

/** A command that waits for the owner's yes, in the bell. It is answered in its window, which says what it will do. */
export function CommandAskRow({ ask, onOpen }: { ask: CommandRun; onOpen: () => void }) {
  return (
    <button
      type="button"
      className="flex w-full cursor-pointer items-start gap-2.5 border-b border-primary/25 bg-primary/8 px-3 py-2.5 text-left outline-none hover:bg-primary/12 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => {
        onOpen();
        useDialogs.getState().openCommandAsk(ask.id);
      }}
    >
      <TerminalIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium wrap-anywhere">{askTitle(ask)}</span>
        <span className="block text-xs text-muted-foreground wrap-anywhere">
          Asked {formatRelativeTimeLabel(ask.createdAt)} by {askedBy(ask)}
        </span>
      </span>
    </button>
  );
}
