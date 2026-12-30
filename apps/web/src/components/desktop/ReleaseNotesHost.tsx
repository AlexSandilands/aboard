import { WindowLoadFailed } from "~/components/layout/WindowLoadFailed";
import { useWindowScript } from "~/hooks/useWindowScript";
import { windowScript } from "~/lib/windowScript.logic";
import { useDialogs } from "~/state/ui";
import { useReleaseNotes } from "./useReleaseNotes";

const dialogScript = windowScript(() => import("./ReleaseNotesDialog"));

/**
 * Mounted once in the AppShell: opens the release notes on the first launch after an update, and holds the dialog
 * Settings opens, whose script loads when it is first opened. Renders nothing outside the desktop shell.
 */
export function ReleaseNotesHost() {
  const notes = useReleaseNotes(true);
  const open = useDialogs((s) => s.releaseNotes !== null) && notes !== null;
  const close = useDialogs((s) => s.closeReleaseNotes);
  const { script, failed, retrying, retry } = useWindowScript(open, dialogScript);
  if (!notes) return null;
  // Closing this one doesn't tell the shell the notes were seen, so they open again on the next launch.
  if (!script)
    return (
      <WindowLoadFailed
        open={open && failed}
        title="Release notes"
        retrying={retrying}
        onRetry={retry}
        onClose={close}
      />
    );
  return (
    <script.ReleaseNotesDialog
      bridge={notes.bridge}
      currentVersion={notes.whatsNew.currentVersion}
      showReleaseNotes={notes.whatsNew.showReleaseNotes}
      onShowReleaseNotesChange={notes.setShowReleaseNotes}
    />
  );
}
