// The setup guide's GitHub step, with the parts of Settings › Source control & issues: this computer's gh, or the server's own
// GitHub App where there is no gh, as in the cloud.
import { useState } from "react";
import { Callout } from "~/components/settings/fleet/parts";
import { ghInUse, githubSetUp, installedOnText } from "~/components/settings/githubApp.logic";
import { ConnectGithubButton, GhRows, GithubLink, useGithubOutcome } from "~/components/settings/GithubParts";
import { SettingsNote, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { CardGroup } from "~/components/shared/CardGroup";
import { useGithubStatus } from "~/state/githubApp";
import { Frame } from "./Frame";
import { useGuide } from "./guide";
import { githubNote } from "./github.logic";

export function GithubStep() {
  const { path, from, set } = useGuide();
  const github = useGithubStatus();
  const [outcome] = useGithubOutcome();
  const [checked, setChecked] = useState(false);
  const status = github.data;
  const app = status?.app;
  const gh = ghInUse(status);
  const done = githubSetUp(status) === true;
  // Which of the two isn't known until the server has said, so the line waits with it.
  const through = !status
    ? ""
    : gh
      ? " through GitHub's own command, gh"
      : " through an app of your own on GitHub, which you make there in one step";
  const as = gh ? " as you," : "";
  const note = outcome && githubNote(outcome, done);
  const check = () => {
    setChecked(true);
    void github.refetch();
  };
  return (
    <Frame
      id="github"
      title={
        done
          ? gh
            ? "You're signed in to GitHub"
            : "GitHub is connected"
          : gh || !status
            ? "Sign in to GitHub"
            : "Connect GitHub"
      }
      line={
        // Signed in with gh, the row below says what is done with it.
        done && gh
          ? null
          : path === "sail"
            ? `Sail opens, reviews and merges pull requests${as}${through}.`
            : `So each task can show its pull request, with its checks and reviews. The board reads them${as}${through}.`
      }
      done={done}
      primary={
        github.error
          ? { label: "Try again", busy: github.isFetching, onClick: () => void github.refetch() }
          : status && !gh
            ? {
                node: (
                  <ConnectGithubButton
                    label={app?.state === "unreadable" ? "Connect again" : "Connect GitHub"}
                    setup={{ from, set }}
                    size="default"
                  />
                ),
              }
            : { label: "I've signed in", busy: github.isFetching, disabled: !status, onClick: check }
      }
    >
      {note ? (
        <Callout tone={note.tone}>
          <p role="status">{note.text}</p>
        </Callout>
      ) : null}
      <CardGroup>
        {github.error ? (
          <SettingsNote>Couldn&apos;t read how this server reaches GitHub. {github.error.message}</SettingsNote>
        ) : !status ? (
          <SettingsNote>Checking GitHub…</SettingsNote>
        ) : gh ? (
          <GhRows gh={gh} orApp={false} />
        ) : app?.state === "connected" ? (
          <SettingsRow
            title={app.app.name}
            description={app.error ?? installedOnText(app.installations)}
            control={<GithubLink href={app.app.installUrl} label="Install on more" />}
          />
        ) : (
          <SettingsRow
            title="GitHub App"
            description={
              app?.state === "unreadable"
                ? "The app was saved with another sign-in secret, so this server can't use its key. Connect again, then delete the old app on GitHub."
                : "You make it on GitHub, then pick the repositories it may use. You come back here after."
            }
          />
        )}
      </CardGroup>
      {checked && gh && !done && !github.isFetching ? (
        <p role="status" className="text-xs text-warning-foreground">
          gh still says that it isn&apos;t signed in on this computer.
        </p>
      ) : null}
    </Frame>
  );
}
