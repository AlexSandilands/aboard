// How the server reaches GitHub, as Settings › Source control & issues and the setup guide's GitHub step both show it.
import { connectFromSetup, GITHUB_APP_CONNECT_PATH, type GitHostStatus, type SetupReturn } from "@repo/contracts";
import { useEffect, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { toBoard } from "~/lib/boardAddress";
import { useOffline } from "~/state/connection";
import { ghRows, githubOutcome } from "./githubApp.logic";
import type { GitHostRow } from "./integrations.logic";
import { CommandSnippet, SettingsRow } from "./shell/settingsLayout";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

/** A link to GitHub, as a button: it opens there in a new tab. */
export const GithubLink = ({ href, label }: { href: string; label: string }) => (
  <Button size="sm" variant="outline" render={<a href={href} target="_blank" rel="noreferrer" aria-label={label} />}>
    {label}
  </Button>
);

/** What GitHub's return (to Settings, or to the setup guide) said, read once and then taken out of the address. */
export function useGithubOutcome() {
  const [outcome, setOutcome] = useState(() => githubOutcome(window.location.search));
  useEffect(() => {
    if (!outcome) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    window.history.replaceState(window.history.state, "", url);
  }, [outcome]);
  return [outcome, () => setOutcome(null)] as const;
}

function GhRow({ row, installed, id }: { row: GitHostRow; installed: boolean; id?: SettingId }) {
  return (
    <SettingsRow
      id={id}
      title={row.title}
      description={row.description}
      control={
        <>
          {installed ? null : <GithubLink href="https://cli.github.com" label="Get gh" />}
          <Badge variant={row.badge.variant}>{row.badge.text}</Badge>
        </>
      }
    >
      {row.command ? (
        <div className="max-w-xl pt-2">
          <CommandSnippet command={row.command} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

/**
 * This computer's `gh`, which reaches GitHub while no app does (ADR 0049): who it is signed in as, or how to get
 * there. `orApp`: the app is offered beside it.
 */
export function GhRows({ gh, orApp = true }: { gh: GitHostStatus; orApp?: boolean }) {
  const [first, ...others] = ghRows(gh, { orApp });
  return (
    <>
      <GhRow id="integrations.github.gh" row={first} installed={gh.available} />
      {others.map((row, i) => (
        // One host each, in gh's order; two hosts may have the same account.
        <GhRow key={`${row.title} ${String(i)}`} row={row} installed />
      ))}
    </>
  );
}

/** To the page that makes the server's own app on GitHub. `setup`: the setup guide's step it is on, where GitHub's return goes. */
export function ConnectGithubButton({
  label,
  setup,
  variant = "default",
  size = "sm",
}: {
  label: string;
  setup?: SetupReturn;
  variant?: "default" | "outline";
  size?: "sm" | "default";
}) {
  const offline = useOffline();
  const path = setup ? connectFromSetup(setup) : GITHUB_APP_CONNECT_PATH;
  return (
    <Button
      size={size}
      variant={variant}
      // A link isn't switched off with the settings around it, and offline it would leave for a page nobody serves.
      disabled={offline}
      render={offline ? undefined : <a href={toBoard(path)} aria-label={label} />}
    >
      {label}
    </Button>
  );
}
