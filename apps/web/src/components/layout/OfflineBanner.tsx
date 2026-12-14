import { WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Spinner } from "~/components/ui/spinner";
import { useReadOnly } from "~/state/connection";

/** Says that a cloud board has lost its server, over the board and in the Settings window. Nothing while it is there. */
export function OfflineBanner() {
  const offline = useReadOnly();
  return (
    // Always there, so that a screen reader hears it fill and empty.
    <div role="status" className="shrink-0">
      {offline ? (
        <div className="flex items-center gap-2 border-b border-warning/32 bg-warning-surface px-3 py-2 text-sm text-warning-foreground sm:px-4">
          <WifiOffIcon aria-hidden className="size-4 shrink-0" />
          <p className="min-w-0 flex-1">
            <span className="font-medium">Offline.</span> This is the board as it last was. You can read it, and edit it
            again once it has reconnected.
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
 * Switches off every control inside while a cloud board is offline, and keeps what was typed in them. Links still open
 * and text can still be selected. A disabled fieldset does it, so a control added later is covered too; the API client
 * refuses whatever is left outside one.
 */
export function EditingControls({ children }: { children: ReactNode }) {
  return (
    <fieldset disabled={useReadOnly()} className="contents">
      {children}
    </fieldset>
  );
}
