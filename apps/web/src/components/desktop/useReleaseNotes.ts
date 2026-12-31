import type { DesktopWhatsNew } from "@repo/contracts";
import { useEffect, useMemo } from "react";
import { desktopBridge } from "~/lib/desktopBridge";
import { useDialogs } from "~/state/ui";
import { releaseNotesBridge, type ReleaseNotesBridge } from "./releaseNotes.logic";
import { createWhatsNewStore } from "./whatsNewStore";

const store = createWhatsNewStore();
/** The dialog opens by itself at most once per page load. */
let openedPending = false;

export interface ReleaseNotes {
  bridge: ReleaseNotesBridge;
  whatsNew: DesktopWhatsNew;
  setShowReleaseNotes: (enabled: boolean) => void;
}

/**
 * The desktop app's release notes: whether they show after updates, and the shell's methods. Null outside the desktop
 * shell, in a shell from before release notes, and until the shell has answered. With `openPending` (the host only),
 * it opens the dialog once the shell says this launch is the first after an update.
 */
export function useReleaseNotes(openPending = false): ReleaseNotes | null {
  const bridge = useMemo(() => releaseNotesBridge(desktopBridge()), []);
  const whatsNew = store.useWhatsNew((s) => s.whatsNew);
  useEffect(() => {
    const shell = desktopBridge();
    if (bridge && shell) void store.connect(shell);
  }, [bridge]);
  // Whichever caller asked first, only the host opens the dialog.
  useEffect(() => {
    if (!openPending || openedPending || !whatsNew) return;
    openedPending = true;
    const { since, showReleaseNotes } = whatsNew;
    if (since !== null && showReleaseNotes && !useDialogs.getState().releaseNotes) {
      useDialogs.getState().openReleaseNotes({ mode: "update", since });
    }
  }, [openPending, whatsNew]);
  return useMemo(
    () =>
      bridge && whatsNew
        ? {
            bridge,
            whatsNew,
            setShowReleaseNotes: (enabled) => {
              store.show(enabled);
              bridge.setShowReleaseNotes(enabled);
            },
          }
        : null,
    [bridge, whatsNew],
  );
}
