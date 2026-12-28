// Cortex's version, whether a newer one is out, and how to install it on the kind of host it runs on.
import { type AppSettings, BRAND, type CortexUpdate, isPrereleaseVersion } from "@repo/contracts";
import { DownloadIcon, ExternalLinkIcon, RotateCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { updateStatusView } from "~/components/desktop/desktopUpdate.logic";
import { UpdateButton, UpdateStatus } from "~/components/desktop/DesktopAppSection";
import { useDesktopUpdate } from "~/components/desktop/useDesktopUpdate";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { useNow } from "~/hooks/useNow";
import { cortexIsAway, useCancelCortexUpdate, useCortexUpdate } from "~/state/cortexUpdate";
import { useUpdateSettings } from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import { DetailSection } from "../agents/SplitCard";
import { CommandSnippet, SettingsLink, SettingsRow } from "../shell/settingsLayout";
import { Callout } from "../fleet/parts";
import { asSentence } from "../fleet/fleet.logic";
import { UpdateNowDialog } from "./UpdateNowDialog";
import {
  appUpdateOffer,
  cortexUpdateView,
  pageIsOld,
  type UpdateProgressView,
  updateOutcomeView,
  updateProgressView,
  updateSteps,
} from "./cortexUpdate.logic";

const checksOf = (settings: AppSettings) => settings.checkForUpdates;

/** `here`: Cortex runs on the computer this window is on, so the app around the window is the one that runs it. */
export function CortexUpdateSection({ here }: { here: boolean }) {
  const query = useCortexUpdate();
  const { data: update, isFetching } = query;
  const [asking, setAsking] = useState(false);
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
  const progress = updateProgressView(update, cortexIsAway(query));
  const outcome = updateOutcomeView(update, now);
  const itself = update.updatesItself ? release : null;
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
              view={
                appView ?? {
                  percent: null,
                  ...(progress
                    ? { badge: { label: "Updating", tone: "info" }, text: "" }
                    : cortexUpdateView(update, { on, checking: isFetching, now })),
                }
              }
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
              <>
                <Button
                  size="sm"
                  variant="outline"
                  render={<a href={release.url} target="_blank" rel="noreferrer" aria-label="Release notes" />}
                >
                  <ExternalLinkIcon />
                  Release notes
                </Button>
                {itself && !progress ? (
                  <EditingControls ofServer>
                    <Button size="sm" onClick={() => setAsking(true)}>
                      <DownloadIcon />
                      Update now
                    </Button>
                  </EditingControls>
                ) : null}
              </>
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
          ) : (
            <>
              {progress ? <Progress view={progress} /> : null}
              {outcome ? (
                <div className="mt-3 max-w-2xl">
                  <Callout tone={outcome.tone}>
                    <p>{outcome.title}</p>
                    {outcome.text ? <p className="text-xs break-words">{asSentence(outcome.text)}</p> : null}
                  </Callout>
                </div>
              ) : null}
              {pageIsOld(update, BRAND.version) ? <ReloadPage /> : null}
              {release && !update.updatesItself ? <Steps update={update} /> : null}
              {update.runBy === "railway" ? <RailwayUpdates /> : null}
            </>
          )}
        </SettingsRow>
        {asking && itself ? (
          <UpdateNowDialog from={update.version} to={itself.version} onClose={() => setAsking(false)} />
        ) : null}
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

function Progress({ view }: { view: UpdateProgressView }) {
  const cancel = useCancelCortexUpdate();
  return (
    <div className="mt-3 flex max-w-2xl flex-col gap-2 rounded-lg bg-info/8 px-3 py-2.5 text-sm dark:bg-info/16">
      <div className="flex items-center gap-2" role="status">
        <Spinner size="xs" />
        <p className="font-medium">{view.title}</p>
      </div>
      {view.waitingFor.length > 0 ? (
        <ul aria-label="What the update waits for" className="list-disc space-y-0.5 ps-5 break-words">
          {view.waitingFor.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-muted-foreground">{view.text}</p>
      {view.canCancel ? (
        <EditingControls ofServer>
          <Button
            size="sm"
            variant="outline"
            className="self-start"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate()}
          >
            Cancel
          </Button>
        </EditingControls>
      ) : null}
    </div>
  );
}

/** What was typed on the page would go with it, so it is the reader's to press. */
const ReloadPage = () => (
  <div className="mt-3 flex max-w-2xl flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
    <p>This page is still from v{BRAND.version}.</p>
    <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
      <RotateCwIcon />
      Reload
    </Button>
  </div>
);

function Steps({ update }: { update: CortexUpdate }) {
  return (
    <div className="mt-3 max-w-2xl space-y-2.5 text-xs leading-normal text-muted-foreground">
      <ol aria-label="How to update" className="list-decimal space-y-2.5 ps-4 marker:text-muted-foreground/70">
        <li>
          <BackupFirst />
        </li>
        {updateSteps(update).map(({ text, command, link }) => (
          <li key={text}>
            {withCode(text)}
            {command ? (
              <div className="mt-1.5">
                <CommandSnippet command={command} wrap />
              </div>
            ) : null}
            {link ? (
              <Button
                size="sm"
                variant="outline"
                className="mt-1.5 flex w-fit"
                render={<a href={link.href} target="_blank" rel="noreferrer" aria-label={link.label} />}
              >
                <ExternalLinkIcon />
                {link.label}
              </Button>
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

/** Railway's own, which it does without asking Cortex: https://docs.railway.com/deployments/image-auto-updates. */
const RailwayUpdates = () => (
  <p className="mt-3 max-w-2xl text-xs leading-normal text-muted-foreground">
    Railway can also do it by itself: under the service&apos;s Settings → Source, press Configure Auto Updates, and
    choose which updates to take and when. It doesn&apos;t wait for anything, so keep{" "}
    <SettingsLink to="board.data.backup">backups</SettingsLink> on.
  </p>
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
  if (!data?.progress && !(on && data?.release)) return null;
  return (
    <Badge variant="info" size="sm">
      {data.progress ? "Updating" : "Update available"}
    </Badge>
  );
}
