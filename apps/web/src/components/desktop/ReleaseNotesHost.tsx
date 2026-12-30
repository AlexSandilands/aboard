import { useEffect, useState } from "react";
import { LoadFailed } from "~/components/layout/LoadFailed";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { useDialogs } from "~/state/ui";
import type * as ReleaseNotesModule from "./ReleaseNotesDialog";
import { useReleaseNotes } from "./useReleaseNotes";

/** The dialog's script, once it has opened: a browser never needs it. Not `React.lazy`, which remembers a failed load for good. */
function useReleaseNotesDialog(open: boolean) {
  const [loaded, setLoaded] = useState<typeof ReleaseNotesModule | null>(null);
  const [failed, setFailed] = useState(false);
  const wanted = open && !loaded && !failed;
  useEffect(() => {
    if (wanted) void import("./ReleaseNotesDialog").then(setLoaded, () => setFailed(true));
  }, [wanted]);
  return { ReleaseNotesDialog: loaded?.ReleaseNotesDialog, failed, retry: () => setFailed(false) };
}

/**
 * Mounted once in the AppShell: opens the release notes on the first launch after an update, and holds the dialog
 * Settings opens. Renders nothing outside the desktop shell.
 */
export function ReleaseNotesHost() {
  const notes = useReleaseNotes(true);
  const open = useDialogs((s) => s.releaseNotes !== null);
  const close = useDialogs((s) => s.closeReleaseNotes);
  const { ReleaseNotesDialog, failed, retry } = useReleaseNotesDialog(notes !== null && open);
  if (!notes) return null;
  if (!ReleaseNotesDialog) {
    // Closing this tells the shell nothing, so notes nobody could read come back at the next launch.
    return (
      <Dialog open={open && failed} onOpenChange={(next) => !next && close()}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Release notes</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <LoadFailed title="Couldn't load the release notes" onRetry={retry} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    );
  }
  return (
    <ReleaseNotesDialog
      bridge={notes.bridge}
      currentVersion={notes.whatsNew.currentVersion}
      showReleaseNotes={notes.whatsNew.showReleaseNotes}
      onShowReleaseNotesChange={notes.setShowReleaseNotes}
    />
  );
}
