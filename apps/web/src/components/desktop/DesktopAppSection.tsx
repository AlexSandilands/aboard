import { INSIDERS_PKGNAME, BRAND, type DesktopUpdateState } from "@repo/contracts";
import { ExternalLinkIcon, RotateCwIcon, ScrollTextIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { SettingsRow, SettingsSection } from "~/components/settings/shell/settingsLayout";
import { IS_MAC } from "~/components/layout/keyboard";
import { useNow } from "~/hooks/useNow";
import { useDialogs } from "~/state/ui";
import { updateStatusView, type UpdateStatusView } from "./desktopUpdate.logic";
import { CortexRow } from "./DesktopCortexRow";
import { useDesktopBoards, type DesktopBoardsControl } from "./useDesktopBoards";
import { useDesktopUpdate, type DesktopUpdate } from "./useDesktopUpdate";
import { useReleaseNotes, type ReleaseNotes } from "./useReleaseNotes";

const SAME_SWITCH = `The ${IS_MAC ? "menu bar icon's" : "tray"} menu has the same switch.`;

/** Settings → General → Desktop app: the app's version and its updates. Only in the desktop shell. */
export function DesktopAppSection() {
  const update = useDesktopUpdate();
  // Null in a shell from before release notes, which then has no rows for them.
  const notes = useReleaseNotes();
  // Null in a shell from before Cortex, which then has no row for it.
  const boards = useDesktopBoards();
  if (!update) return null;
  return <DesktopAppRows update={update} notes={notes} boards={boards} />;
}

/** Where an update stands: a badge, a sentence and a download's progress. The Cortex page says the same of its own. */
export function UpdateStatus({ view }: { view: Pick<UpdateStatusView, "badge" | "text" | "percent"> }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {view.badge ? (
        <Badge variant={view.badge.tone} size="sm">
          {view.badge.label}
        </Badge>
      ) : null}
      {view.text ? <span>{view.text}</span> : null}
      {view.percent !== null ? (
        <>
          <span
            role="progressbar"
            aria-label="Download progress"
            aria-valuenow={view.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            className="inline-block h-1 w-32 overflow-hidden rounded-full bg-muted"
          >
            <span className="block h-full bg-primary transition-[width]" style={{ width: `${view.percent}%` }} />
          </span>
          <span className="font-mono">{view.percent}%</span>
        </>
      ) : null}
    </div>
  );
}

/** What to do about the app's update now: check, restart to install it, or read about it. */
export function UpdateButton({ update, button }: { update: DesktopUpdate; button: UpdateStatusView["button"] }) {
  const run = () => {
    if (button.action === "check") update.check();
    else if (button.action === "install") update.install();
    else if (button.action === "notes") update.openReleaseNotes();
  };
  return (
    <Button size="sm" variant={button.primary ? "default" : "outline"} disabled={button.action === null} onClick={run}>
      {button.action === "install" ? <RotateCwIcon /> : null}
      {button.action === "notes" ? <ExternalLinkIcon /> : null}
      {button.label}
    </Button>
  );
}

function DesktopAppRows({
  update,
  notes,
  boards,
}: {
  update: DesktopUpdate;
  notes: ReleaseNotes | null;
  boards: DesktopBoardsControl | null;
}) {
  const openReleaseNotes = useDialogs((s) => s.openReleaseNotes);
  const { state } = update;
  // Keeps "Checked 12 minutes ago" current while the page is open.
  const now = useNow(60_000, state.status === "up-to-date");
  const view = updateStatusView(state, now.getTime());
  // Dev and sandbox shells, builds from source: nothing to check or install.
  const off = state.mode === "disabled";
  return (
    <SettingsSection id="board.desktop.settings" title="Desktop app">
      {boards ? <CortexRow control={boards} /> : null}
      <SettingsRow
        id="board.desktop.version"
        title={
          <>
            Version{" "}
            <span className="ms-1 font-mono text-xs font-normal text-muted-foreground">v{state.currentVersion}</span>
            {state.currentVersion.includes("-") ? (
              <Badge variant="info" size="sm" className="ms-2 align-middle">
                Pre-release
              </Badge>
            ) : null}
          </>
        }
        description={
          state.mode === "notice-only"
            ? "New versions come from the project's GitHub releases; this install is updated the way it was installed."
            : "Updates come from the project's GitHub releases and download in the background."
        }
        status={<UpdateStatus view={view} />}
        control={
          <>
            {notes ? (
              <Button size="sm" variant="ghost" onClick={() => openReleaseNotes({ mode: "history" })}>
                <ScrollTextIcon />
                Release notes
              </Button>
            ) : state.status === "ready" ? (
              <Button size="sm" variant="ghost" onClick={update.openReleaseNotes}>
                Release notes
              </Button>
            ) : null}
            {off ? null : <UpdateButton update={update} button={view.button} />}
          </>
        }
      />
      <SettingsRow
        id="board.desktop.auto-check"
        title="Check for updates automatically"
        description={
          state.mode === "notice-only"
            ? `Checks an hour apart for a new version. ${SAME_SWITCH}`
            : `Checks an hour apart and downloads new versions in the background. Nothing installs until you restart. ${SAME_SWITCH}`
        }
        control={
          <Switch
            aria-label="Check for updates automatically"
            checked={state.autoCheck && !off}
            disabled={off}
            onCheckedChange={update.setAutoCheck}
          />
        }
      />
      {update.setInsiders ? (
        <SettingsRow
          id="board.desktop.insiders"
          title="Get Insiders updates"
          description={insidersDescription(state)}
          control={
            <Switch
              aria-label="Get Insiders updates"
              checked={state.insiders}
              disabled={off || state.insidersFrom === "package"}
              onCheckedChange={update.setInsiders}
            />
          }
        />
      ) : null}
      {notes ? (
        <SettingsRow
          id="board.desktop.show-release-notes"
          title="Show release notes after updating"
          description="Opens them on the first launch of a new version, with everything since the version you last saw."
          control={
            <Switch
              aria-label="Show release notes after updating"
              checked={notes.whatsNew.showReleaseNotes}
              onCheckedChange={notes.setShowReleaseNotes}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}

/** What the Insiders switch does here, and what it costs: a pre-release runs on the real board's data. */
function insidersDescription(state: DesktopUpdateState): string {
  const data = "They run on your real board, and a new version's changes to its data can't be undone";
  if (state.insidersFrom === "package") {
    // pacman compares versions only within one package, so swapping back to the stable package before its version
    // catches up installs an older version on data the pre-release already changed.
    return state.insiders
      ? `Pre-releases come through pacman with the ${INSIDERS_PKGNAME} package. ${data}. For normal releases only, wait for the release that follows this version, then sudo pacman -S ${BRAND.id}: switching sooner installs an older version.`
      : `pacman decides: the ${BRAND.id} package gets normal releases only. For pre-releases too: sudo pacman -S ${INSIDERS_PKGNAME}. ${data}.`;
  }
  return `Also takes pre-releases (like 1.5.0-rc.1), to try a version before everyone else. ${data}, so turning this off keeps you on a pre-release until a normal release passes it.`;
}
