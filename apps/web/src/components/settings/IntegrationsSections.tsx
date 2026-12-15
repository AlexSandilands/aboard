import { gitHostDefinition, type AppSettings, type GitHostStatus } from "@repo/contracts";
import { useEffect, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { useConnectGithub, useDisconnectGithub, useGithubAppStatus } from "~/state/githubApp";
import { useUpdateSettings } from "~/state/mutations";
import { Callout } from "./fleet/parts";
import {
  githubAppDot,
  githubOutcome,
  githubOutcomeNote,
  githubRepositoryRow,
  installedOnText,
} from "./githubApp.logic";
import { gitHostAccountRow, gitHostDot, type IntegrationDot } from "./integrations.logic";
import { SettingsNote, SettingsRow, SettingsSection, StatusDot } from "./settingsLayout";

const Dot = ({ dot }: { dot: IntegrationDot }) => <StatusDot tone={dot.tone} label={dot.label} />;

/** One section per git host kind the board knows (GitHub today): its CLI, the hosts it is signed in to, and polling. */
export function GitHostsSection({
  settings,
  statuses,
}: {
  settings: AppSettings;
  statuses: readonly GitHostStatus[] | undefined;
}) {
  // While the status loads, GitHub's section shows as checking, so the page doesn't jump when it arrives.
  const shown = statuses ?? [undefined];
  return (
    <>
      {shown.map((status, i) => (
        <GitHostSection
          key={status?.kind ?? "loading"}
          settings={settings}
          status={status}
          withPolling={i === shown.length - 1}
        />
      ))}
    </>
  );
}

function GitHostSection({
  settings,
  status,
  withPolling,
}: {
  settings: AppSettings;
  status: GitHostStatus | undefined;
  /** Polling is one setting for every host, shown once, under the last. */
  withPolling: boolean;
}) {
  const updateSettings = useUpdateSettings();
  const host = gitHostDefinition(status?.kind ?? "github");
  const { cli } = host;
  const description =
    status === undefined
      ? `Checking the ${cli.label}...`
      : !status.available
        ? `${cli.name} isn't installed. ${host.terminology.short} links still work, without live status.`
        : !status.authenticated
          ? (status.error ?? `${cli.name} isn't signed in. Run \`${cli.loginCommand()}\`.`)
          : `${host.terminology.short} status and merging use the account ${cli.name} is signed in with.`;
  return (
    // The ids are GitHub's, the one kind there is: the settings search finds rows by their literal ids. A second kind
    // gets ids of its own here and entries in settingsIndex.
    <SettingsSection id="integrations.github.status" title={host.label} status={<Dot dot={gitHostDot(status)} />}>
      <SettingsRow
        id="integrations.github.cli"
        title={status?.version ? `${cli.label} ${status.version}` : cli.label}
        description={description}
        info={`Add a ${host.label} Enterprise host with \`${cli.loginCommand("<host>")}\`.`}
        control={
          status === undefined ? null : status.available && status.authenticated ? (
            <Badge variant="success">Ready</Badge>
          ) : (
            <Badge variant="warning">{status.available ? "Not signed in" : "Not found"}</Badge>
          )
        }
      />
      {status?.accounts.map((account) => {
        const row = gitHostAccountRow(status.kind, account);
        return (
          <SettingsRow
            key={account.host}
            id={`integrations.github.host-${account.host}`}
            title={account.host}
            description={row.description}
            control={<Badge variant={row.badge.variant}>{row.badge.text}</Badge>}
          />
        );
      })}
      {withPolling ? (
        <SettingsRow
          id="integrations.github.poll-prs"
          title={`Poll ${host.terminology.short} status`}
          description={`Refresh the state, checks and reviews of ${host.terminology.short} links every 2 minutes.`}
          info={`Covers ${host.site} and the Enterprise hosts ${cli.name} is signed in to.`}
          control={
            <Switch
              aria-label={`Poll ${host.terminology.short} status`}
              checked={settings.githubPolling}
              onCheckedChange={(checked) => updateSettings.mutate({ githubPolling: checked })}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}

/** Polling is one setting for every host; on a cloud board it sits under the app's section. */
function PollRow({ settings }: { settings: AppSettings }) {
  const updateSettings = useUpdateSettings();
  return (
    <SettingsRow
      id="integrations.github.poll-prs"
      title="Poll PR status"
      description="Refresh the state, checks and reviews of PR links every 2 minutes."
      control={
        <Switch
          aria-label="Poll PR status"
          checked={settings.githubPolling}
          onCheckedChange={(checked) => updateSettings.mutate({ githubPolling: checked })}
        />
      }
    />
  );
}

/** A link to GitHub, as a button: it opens there in a new tab. */
const GithubLink = ({ href, label }: { href: string; label: string }) => (
  <Button size="xs" variant="outline" render={<a href={href} target="_blank" rel="noreferrer" aria-label={label} />}>
    {label}
  </Button>
);

/** What GitHub's return to Settings said, read once and then taken out of the address. */
function useGithubOutcome() {
  const [outcome, setOutcome] = useState(() => githubOutcome(window.location.search));
  useEffect(() => {
    if (!outcome) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    window.history.replaceState(window.history.state, "", url);
  }, [outcome]);
  return [outcome, () => setOutcome(null)] as const;
}

/**
 * Settings › Integrations › GitHub on a cloud board (ADR 0034): the server's own GitHub App in place of `gh`. Connecting
 * and disconnecting are the owner's, and apply to every board on the server.
 */
export function GithubAppSection({ settings }: { settings: AppSettings }) {
  const status = useGithubAppStatus();
  const connect = useConnectGithub();
  const disconnect = useDisconnectGithub();
  const [confirming, setConfirming] = useState(false);
  const [outcome, dismissOutcome] = useGithubOutcome();
  const data = status.data;
  const note = outcome ? githubOutcomeNote(outcome) : null;
  const connectButton = (label: string) => (
    <Button size="xs" disabled={connect.isPending} onClick={() => connect.mutate()}>
      {connect.isPending ? <Spinner size="xs" /> : null}
      {label}
    </Button>
  );
  return (
    <SettingsSection id="integrations.github.status" title="GitHub" status={<Dot dot={githubAppDot(data)} />}>
      {note ? (
        <div className="px-3 pt-3 sm:px-4">
          <Callout tone={note.tone === "error" ? "error" : "success"}>
            <div className="flex items-start justify-between gap-3">
              <p role="status">{note.text}</p>
              <Button size="xs" variant="ghost" onClick={dismissOutcome}>
                Dismiss
              </Button>
            </div>
          </Callout>
        </div>
      ) : null}
      {status.error ? (
        <SettingsRow
          id="integrations.github.app"
          title="GitHub App"
          description={`Couldn't read the app's status. ${status.error.message}`}
          control={
            <Button size="xs" variant="outline" disabled={status.isFetching} onClick={() => void status.refetch()}>
              {status.isFetching ? "Trying…" : "Try again"}
            </Button>
          }
        />
      ) : !data ? (
        <SettingsNote>Checking the GitHub App...</SettingsNote>
      ) : data.state === "none" ? (
        <SettingsRow
          id="integrations.github.app"
          title="GitHub App"
          description="This server reaches GitHub through an app of its own, which you make on GitHub in one step and install on the repositories it may use. It reads pull requests and issues, and merges as the app."
          info="One app serves every board on this server; each board reaches only its own projects' repositories."
          control={connectButton("Connect GitHub")}
        />
      ) : data.state === "unreadable" ? (
        <SettingsRow
          id="integrations.github.app"
          title="GitHub App"
          description="The app was saved with another sign-in secret, so this server can't use its key. Connect again, then delete the old app on GitHub."
          control={connectButton("Connect again")}
        />
      ) : (
        <>
          <SettingsRow
            id="integrations.github.app"
            title={data.app.name}
            // Unread, its installations aren't known: the error says why instead.
            description={`Owned by ${data.app.owner}. ${data.error ? "" : installedOnText(data.installations)}`.trim()}
            status={data.error ?? undefined}
            control={
              <>
                <GithubLink href={data.app.installUrl} label="Install on more" />
                <Button size="xs" variant="destructive-outline" onClick={() => setConfirming(true)}>
                  Disconnect…
                </Button>
              </>
            }
          >
            {confirming ? (
              <div className="pt-3">
                <Callout tone="error">
                  <p>
                    <strong className="font-semibold">Disconnect GitHub from every board on this server?</strong> They
                    stop reading and merging pull requests until it is connected again. The app stays on GitHub: delete
                    it from{" "}
                    <a className="underline" href={data.app.settingsUrl} target="_blank" rel="noreferrer">
                      its settings there
                    </a>
                    .
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={disconnect.isPending}
                      onClick={() => disconnect.mutate(undefined, { onSuccess: () => setConfirming(false) })}
                    >
                      Disconnect
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setConfirming(false)}>
                      Cancel
                    </Button>
                  </div>
                </Callout>
              </div>
            ) : null}
          </SettingsRow>
          {data.repositories.map((repo) => {
            const row = githubRepositoryRow(repo);
            return (
              <SettingsRow
                key={repo.repository}
                id={`integrations.github.repo-${repo.repository}`}
                title={repo.repository}
                description={row.description}
                control={
                  <>
                    {row.install ? <GithubLink href={data.app.installUrl} label="Install" /> : null}
                    <Badge variant={row.badge.variant}>{row.badge.text}</Badge>
                  </>
                }
              />
            );
          })}
        </>
      )}
      <PollRow settings={settings} />
    </SettingsSection>
  );
}
