// Cortex's version, whether a newer one is out, and how to install it on the kind of host it runs on.
import { type AppSettings, type CortexUpdate, isPrereleaseVersion } from "@repo/contracts";
import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { updateStatusView } from "~/components/desktop/desktopUpdate.logic";
import { UpdateButton, UpdateStatus } from "~/components/desktop/DesktopAppSection";
import { useDesktopUpdate } from "~/components/desktop/useDesktopUpdate";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { useNow } from "~/hooks/useNow";
import { useCortexUpdate } from "~/state/cortexUpdate";
import { useUpdateSettings } from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import { DetailSection } from "../agents/SplitCard";
import { CommandSnippet, SettingsLink, SettingsRow } from "../shell/settingsLayout";
import { appUpdateOffer, cortexUpdateView, updateSteps } from "./cortexUpdate.logic";

const checksOf = (settings: AppSettings) => settings.checkForUpdates;

/** `here`: Cortex runs on the computer this window is on, so the app around the window is the one that runs it. */
export function CortexUpdateSection({ here }: { here: boolean }) {
  const { data: update, isFetching } = useCortexUpdate();
  const app = useDesktopUpdate();
  const on = useSettingsSelect(checksOf) ?? true;
  const save = useUpdateSettings("Couldn't save Check for new versions");
  const now = useNow(60_000).getTime();
  // A build from source has no version to compare, and nothing here to say.
  if (!update || update.runBy === "source") return null;
  const byApp = update.runBy === "desktop" && here ? app : null;
  const appView = byApp && updateStatusView(byApp.state, now);
  const appOffer = byApp && appUpdateOffer(byApp.state);
  const { release } = on ? update : { release: null };
  return (
    <div id="server.updates" className="scroll-mt-4">
      <DetailSection title="Updates">
        <SettingsRow
          id="server.updates.version"
          title={
            <>
              Version{" "}
              <span className="ms-1 font-mono text-xs font-normal text-muted-foreground">v{update.version}</span>
              {isPrereleaseVersion(update.version) ? (
                <Badge variant="info" size="sm" className="ms-2 align-middle">
                  Pre-release
                </Badge>
              ) : null}
            </>
          }
          description={byApp ? "Updates with the app." : undefined}
          status={
            <UpdateStatus
              view={appView ?? { percent: null, ...cortexUpdateView(update, { on, checking: isFetching, now }) }}
            />
          }
          control={
            byApp && appView ? (
              byApp.state.mode === "disabled" ? undefined : (
                <>
                  {appOffer?.notesButton ? (
                    <Button size="sm" variant="ghost" onClick={byApp.openReleaseNotes}>
                      Release notes
                    </Button>
                  ) : null}
                  <UpdateButton update={byApp} button={appView.button} />
                </>
              )
            ) : release ? (
              <Button
                size="sm"
                variant="outline"
                render={<a href={release.url} target="_blank" rel="noreferrer" aria-label="Release notes" />}
              >
                <ExternalLinkIcon />
                Release notes
              </Button>
            ) : undefined
          }
        >
          {appOffer ? (
            <div className="mt-3 max-w-2xl space-y-2.5 text-xs leading-normal text-muted-foreground">
              <p>
                <BackupFirst />
              </p>
              <MachinesFollow />
            </div>
          ) : release ? (
            <Steps update={update} />
          ) : null}
        </SettingsRow>
        {update.runBy === "desktop" ? null : (
          <EditingControls className="block">
            <SettingsRow
              id="server.updates.check"
              title="Check for new versions"
              description="Cortex asks GitHub once a day. The request says nothing about you or your boards, and nothing is installed by itself."
              control={
                <Switch
                  aria-label="Check for new versions"
                  checked={on}
                  onCheckedChange={(checkForUpdates) => save.mutate({ checkForUpdates })}
                />
              }
            />
          </EditingControls>
        )}
      </DetailSection>
    </div>
  );
}

function Steps({ update }: { update: CortexUpdate }) {
  return (
    <div className="mt-3 max-w-2xl space-y-2.5 text-xs leading-normal text-muted-foreground">
      <ol aria-label="How to update" className="list-decimal space-y-2.5 ps-4 marker:text-muted-foreground/70">
        <li>
          <BackupFirst />
        </li>
        {updateSteps(update).map(({ text, command }) => (
          <li key={text}>
            {withCode(text)}
            {command ? (
              <div className="mt-1.5">
                <CommandSnippet command={command} wrap />
              </div>
            ) : null}
          </li>
        ))}
      </ol>
      <MachinesFollow />
    </div>
  );
}

const BackupFirst = () => (
  <>
    Make a <SettingsLink to="board.data.backup">backup</SettingsLink> first. Once updated, Cortex can&apos;t go back to
    an older version.
  </>
);

const MachinesFollow = () => <p>Connected machines then update by themselves.</p>;

/** `text` with what is between backticks as code. */
const withCode = (text: string): ReactNode[] =>
  text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      // oxlint-disable-next-line react/no-array-index-key -- the parts of a fixed sentence never move
      <code key={i} className="font-mono text-foreground/90">
        {part}
      </code>
    ) : (
      part
    ),
  );

/** Beside Cortex in the list of machines, while there is something to install. */
export function CortexUpdateBadge() {
  const { data } = useCortexUpdate();
  const on = useSettingsSelect(checksOf) ?? true;
  if (!on || !data?.release) return null;
  return (
    <Badge variant="info" size="sm">
      Update available
    </Badge>
  );
}
