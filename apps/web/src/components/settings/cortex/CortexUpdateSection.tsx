// Cortex's version, whether a newer one is out, and how to install it on the kind of host it runs on.
import { type AppSettings, BRAND, type CortexUpdate, isPrereleaseVersion, updateSteps } from "@repo/contracts";
import { ChevronRightIcon, DownloadIcon, ExternalLinkIcon, RotateCwIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { updateStatusView } from "~/components/desktop/desktopUpdate.logic";
import { UpdateButton, UpdateStatus } from "~/components/desktop/DesktopAppSection";
import { useDesktopUpdate } from "~/components/desktop/useDesktopUpdate";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { useNow } from "~/hooks/useNow";
import { cortexIsAway, useCancelCortexUpdate, useCheckCortexUpdate, useCortexUpdate } from "~/state/cortexUpdate";
import { useUpdateSettings } from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import { DetailSection } from "../agents/SplitCard";
import { CommandSnippet, SettingsLink, SettingsRow } from "../shell/settingsLayout";
import { Callout } from "../fleet/parts";
import { asSentence } from "../fleet/fleet.logic";
import { UpdateNowDialog } from "./UpdateNowDialog";
import {
  appUpdateOffer,
  canCheckNow,
  cortexUpdateView,
  imageNote,
  isHosted,
  pageIsOld,
  type UpdateProgressView,
  updateOutcomeView,
  updateProgressView,
  updateWay,
} from "./cortexUpdate.logic";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

const checksOf = (settings: AppSettings) => settings.checkForUpdates;

/** `here`: Cortex runs on the computer this window is on, so the app around the window is the one that runs it. */
export function CortexUpdateSection({ here }: { here: boolean }) {
  const query = useCortexUpdate();
  const { data: update, isFetching } = query;
  const [asking, setAsking] = useState(false);
  const app = useDesktopUpdate();
  const on = useSettingsSelect(checksOf) ?? true;
  const save = useUpdateSettings("Couldn't save Check for new versions");
  const check = useCheckCortexUpdate();
  const checkedAt = update?.checkedAt;
  // GitHub has answered since, to the daily check or another window: that it didn't is no longer so.
  const forgetFailure = check.reset;
  useEffect(() => forgetFailure(), [checkedAt, forgetFailure]);
  const now = useNow(60_000).getTime();
  // A build from source has no version to compare, and nothing here to say.
  if (!update || update.runBy === "source") return null;
  const byApp = update.runBy === "desktop" && here ? app : null;
  const appView = byApp && updateStatusView(byApp.state, now);
  const appOffer = byApp && appUpdateOffer(byApp.state);
  const { release, upcoming } = on ? update : { release: null, upcoming: null };
  const notes = release ?? upcoming;
  const progress = updateProgressView(update, cortexIsAway(query));
  const outcome = updateOutcomeView(update, now);
  const way = on ? updateWay(update) : null;
  const itself = way?.button ? release : null;
  const canCheck = canCheckNow(update, on);
  return (
    <div id={"server.updates" satisfies SettingId} className="scroll-mt-4">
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
          description={byApp ? "Updates with the app." : (imageNote(update) ?? undefined)}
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
            ) : notes || canCheck ? (
              <>
                {canCheck ? (
                  <EditingControls ofServer>
                    <Button size="sm" variant="outline" busy={check.isPending} onClick={() => check.mutate()}>
                      {check.isPending ? "Checking…" : "Check now"}
                    </Button>
                  </EditingControls>
                ) : null}
                {notes ? (
                  <Button
                    size="sm"
                    variant="outline"
                    render={<a href={notes.url} target="_blank" rel="noreferrer" aria-label="Release notes" />}
                  >
                    <ExternalLinkIcon />
                    Release notes
                  </Button>
                ) : null}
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
              {canCheck && check.error ? (
                <div className="mt-3 max-w-2xl" role="alert">
                  <Callout tone="warning">{asSentence(check.error.message)}</Callout>
                </div>
              ) : null}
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
              {progress ? null : way?.steps === "only" ? (
                <Steps update={update} why={way.why} />
              ) : way?.steps === "other" ? (
                <Collapsible className="mt-3 flex min-w-0 flex-col text-xs">
                  <CollapsibleTrigger className="group flex items-center gap-1 self-start rounded-sm text-muted-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                    <ChevronRightIcon
                      aria-hidden
                      className="size-3.5 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
                    />
                    Update the image instead
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <Steps update={update} why={null} />
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}
            </>
          )}
        </SettingsRow>
        {asking && itself ? (
          <UpdateNowDialog
            from={update.version}
            to={itself.version}
            hosted={isHosted(update)}
            onClose={() => setAsking(false)}
          />
        ) : null}
        {update.runBy === "desktop" ? null : (
          <EditingControls className="block">
            <SettingsRow
              id="server.updates.check"
              title="Check for new versions"
              description="Cortex asks GitHub at least once a day. The request says nothing about you or your boards, and nothing is installed by itself."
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

function Steps({ update, why }: { update: CortexUpdate; why: string | null }) {
  return (
    <div className="mt-3 max-w-2xl space-y-2.5 text-xs leading-normal text-muted-foreground">
      {why ? <p>{why}</p> : null}
      <ol aria-label="How to update" className="list-decimal space-y-2.5 ps-4 marker:text-faint-70">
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
      {update.runBy === "railway" ? <RailwayUpdates /> : null}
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
  <p>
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
