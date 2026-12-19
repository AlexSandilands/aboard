import { WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useConnection, useOffline } from "~/state/connection";
import { editingControlsState } from "~/state/connection.logic";

/** Says that the board has lost its server, over the board and in the Settings window. Nothing while it is there. */
export function OfflineBanner() {
  const offline = useOffline();
  return (
    // Always there, so that a screen reader hears it fill and empty.
    <div role="status" className="shrink-0">
      {offline ? (
        <div className="flex items-center gap-2 border-b border-warning/32 bg-warning-surface px-3 py-2 text-sm text-warning-foreground sm:px-4">
          <WifiOffIcon aria-hidden className="size-4 shrink-0" />
          <p className="min-w-0 flex-1">
            <span className="font-medium">Offline.</span> Read only until it reconnects.
          </p>
          <span className="flex shrink-0 items-center gap-1.5 text-xs max-sm:sr-only">
            <Spinner size="xs" />
            Reconnecting
          </span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Switches off every control inside while the board takes no edits (its server is offline, or the board is archived),
 * and keeps what was typed in them. A disabled fieldset does it, which nothing inside can undo: wrap the controls that
 * edit, not a whole section, so what only reads (a disclosure, a row that opens a task, Copy URL) still works. A menu's
 * items are outside it, in a portal, and take `useReadOnly` themselves. The API client refuses whatever is missed.
 *
 * `ofServer` is for what is the server's and not the board's, such as its devices: an archived board leaves that alone.
 * `hideWhenArchived` is for a pure edit action (Add task, a lane's tools): an archived board, which never takes an edit
 * again, leaves it out rather than show it disabled (editingControlsState).
 *
 * It takes no part in the layout unless given a `className`: around several blocks, that spaces them as their parent does.
 */
export function EditingControls({
  children,
  className,
  ofServer = false,
  hideWhenArchived = false,
}: {
  children: ReactNode;
  className?: string;
  ofServer?: boolean;
  hideWhenArchived?: boolean;
}) {
  const offline = useOffline();
  const archived = useConnection((s) => s.archived);
  const state = editingControlsState({ archived, offline }, { ofServer, hideWhenArchived });
  if (state === "hidden") return null;
  return (
    <fieldset
      disabled={state === "disabled"}
      className={className ? cn("min-w-0 empty:hidden", className) : "contents"}
    >
      {children}
    </fieldset>
  );
}
