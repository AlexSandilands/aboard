import { BRAND, type AppSettings } from "@repo/contracts";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { useDisconnectGithub, useGithubStatus } from "~/state/githubApp";
import { useUpdateSettings } from "~/state/mutations";
import { DetailSection } from "./agents/SplitCard";
import { Callout } from "./fleet/parts";
import { disconnectEffect, ghInUse, githubOutcomeNote, installedOnText } from "./githubApp.logic";
import { ConnectGithubButton, GhRows, GithubLink, useGithubOutcome } from "./GithubParts";
import { SettingsNote, SettingsRow } from "./shell/settingsLayout";

/** The app's logo, as GitHub takes one: `favicons/a-card.svg` as a 200 × 200 PNG (docs/features/cortex.md#github). */
const LOGO_PATH = "/logo.png";

/** Polling is one setting for every host, whatever login it is read with. */
function PollRow({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <SettingsRow
      id="integrations.github.poll-prs"
      title="Keep pull requests up to date"
      description="Checks their state, checks and reviews every 2 minutes."
      control={
        <Switch
          aria-label="Keep pull requests up to date"
          checked={settings.githubPolling}
          onCheckedChange={(checked) => updateSettings.mutate({ githubPolling: checked })}
        />
      }
    />
  );
}

/**
 * Settings › Source control & issues › GitHub: this computer's `gh` (ADR 0049), and the server's own GitHub App (ADR 0034), which
 * takes its place and is all that a server elsewhere has. Connecting and disconnecting the app are the owner's, and apply
 * to every board on the server.
 */
export function GithubConnection({ settings }: { settings: AppSettings }) {
  const status = useGithubStatus();
  const disconnect = useDisconnectGithub();
  const [confirming, setConfirming] = useState(false);
  const [outcome, dismissOutcome] = useGithubOutcome();
  const app = status.data?.app;
  const gh = status.data?.gh ?? null;
  const shownGh = status.error ? null : ghInUse(status.data);
  const note = outcome ? githubOutcomeNote(outcome) : null;
  const connectButton = (label: string) => <ConnectGithubButton label={label} variant={gh ? "outline" : "default"} />;
  return (
    <DetailSection title="Connection">
      {note ? (
        <div className="px-3 py-3 sm:px-4">
          <Callout tone={note.tone === "error" ? "error" : "success"}>
            <div className="flex items-start justify-between gap-3">
              <p role="status">{note.text}</p>
              <Button size="sm" variant="ghost" onClick={dismissOutcome}>
                Dismiss
              </Button>
            </div>
          </Callout>
        </div>
      ) : null}
      {shownGh ? <GhRows gh={shownGh} /> : null}
      {status.error ? (
        <SettingsRow
          id="integrations.github.app"
          title="GitHub"
          description={`Couldn't read how this server reaches GitHub. ${status.error.message}`}
          control={
            <Button size="sm" variant="outline" disabled={status.isFetching} onClick={() => void status.refetch()}>
              {status.isFetching ? "Trying…" : "Try again"}
            </Button>
          }
        />
      ) : !app ? (
        <SettingsNote>Checking GitHub...</SettingsNote>
      ) : app.state === "none" ? (
        <SettingsRow
          id="integrations.github.app"
          title="GitHub App"
          description={
            gh
              ? "Optional. Connect one and every board on this server uses it instead of gh, so reviews and merges show as the app rather than as you."
              : "One app for every board on this server."
          }
          info="You make it on GitHub in one step and install it on the repositories it may use. It reads pull requests and issues, and merges as the app; each board reaches only its own projects' repositories."
          control={connectButton(gh ? "Connect an app" : "Connect GitHub")}
        />
      ) : app.state === "unreadable" ? (
        <SettingsRow
          id="integrations.github.app"
          title="GitHub App"
          description={`The app was saved with another sign-in secret, so this server can't use its key${gh ? " and uses gh meanwhile" : ""}. Connect again, then delete the old app on GitHub.`}
          control={
            <>
              {connectButton("Connect again")}
              {gh ? (
                <Button
                  size="sm"
                  variant="ghost"
                  busy={disconnect.isPending}
                  onClick={() => disconnect.mutate(undefined)}
                >
                  Keep using gh
                </Button>
              ) : null}
            </>
          }
        />
      ) : (
        <>
          <SettingsRow
            id="integrations.github.app"
            title={app.app.name}
            // Unread, its installations aren't known: the error says why instead.
            description={`Owned by ${app.app.owner}. ${app.error ? "" : installedOnText(app.installations)}`.trim()}
            status={app.error ?? undefined}
            control={
              <>
                <GithubLink href={app.app.installUrl} label="Install on more" />
                <Button size="sm" variant="destructive-outline" onClick={() => setConfirming(true)}>
                  Disconnect…
                </Button>
              </>
            }
          >
            {confirming ? (
              <div className="pt-3">
                <Callout tone="error">
                  <p>
                    <strong className="font-semibold">Disconnect the app from every board on this server?</strong>{" "}
                    {disconnectEffect(gh)} The app stays on GitHub: delete it from{" "}
                    <a className="underline" href={app.app.settingsUrl} target="_blank" rel="noreferrer">
                      its settings there
                    </a>
                    .
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="destructive"
                      busy={disconnect.isPending}
                      onClick={() => disconnect.mutate(undefined, { onSuccess: () => setConfirming(false) })}
                    >
                      Disconnect
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                      Cancel
                    </Button>
                  </div>
                </Callout>
              </div>
            ) : null}
          </SettingsRow>
          <SettingsRow
            id="integrations.github.logo"
            title="Add the logo"
            description="GitHub makes the app without a picture, so its comments show a blank one. Download the logo, then upload it on the app's page under Display information."
            control={
              <>
                <Button
                  size="sm"
                  variant="outline"
                  render={<a href={LOGO_PATH} download={`${BRAND.id}-logo.png`} aria-label="Download logo" />}
                >
                  Download logo
                </Button>
                <GithubLink href={app.app.settingsUrl} label="Open app's page" />
              </>
            }
          />
        </>
      )}
      <PollRow settings={settings} />
    </DetailSection>
  );
}
