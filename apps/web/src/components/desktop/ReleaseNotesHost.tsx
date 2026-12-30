import { LazyDialog } from "~/components/layout/LazyDialog";
import { loadable } from "~/lib/loadable.logic";
import { useDialogs } from "~/state/ui";
import { useReleaseNotes } from "./useReleaseNotes";

/** A script of its own, which a browser never needs. */
const dialogScript = loadable(() => import("./ReleaseNotesDialog"));

/**
 * Mounted once in the AppShell: opens the release notes on the first launch after an update, and holds the dialog
 * Settings opens. Renders nothing outside the desktop shell.
 */
export function ReleaseNotesHost() {
  const notes = useReleaseNotes(true);
  const open = useDialogs((s) => s.releaseNotes !== null);
  const close = useDialogs((s) => s.closeReleaseNotes);
  if (!notes) return null;
  return (
    // Closed without its script, it tells the shell nothing, so notes nobody could read come back at the next launch.
    <LazyDialog
      page={dialogScript}
      open={open}
      onClose={close}
      title="Release notes"
      failedTitle="Couldn't load the release notes"
    >
      {({ ReleaseNotesDialog }) => (
        <ReleaseNotesDialog
          bridge={notes.bridge}
          currentVersion={notes.whatsNew.currentVersion}
          showReleaseNotes={notes.whatsNew.showReleaseNotes}
          onShowReleaseNotesChange={notes.setShowReleaseNotes}
        />
      )}
    </LazyDialog>
  );
}
