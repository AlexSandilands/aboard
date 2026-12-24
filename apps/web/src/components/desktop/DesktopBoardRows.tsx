import { LogInIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { SettingsRow } from "~/components/settings/shell/settingsLayout";
import { choiceOf, cortexHost, listProblem, pickerOptions, shownValue } from "./desktopBoards.logic";
import type { DesktopBoardsControl } from "./useDesktopBoards";

/**
 * Settings › General › Desktop app's board rows: which of Cortex's boards the app shows, and how the app stands with that Cortex
 * (docs/features/desktop.md#boards-on-a-cortex). The tray has the same list.
 */
export function DesktopBoardRows({ control }: { control: DesktopBoardsControl }) {
  const { boards } = control;
  const options = pickerOptions(boards);
  const problem = listProblem(boards.list);
  return (
    <>
      <SettingsRow
        id="board.desktop.board"
        title="Board on screen"
        description="The app shows one of Cortex's boards at a time, and the tray has the same list."
        status={problem ? <span>{problem}</span> : null}
        control={
          <Select
            items={options}
            value={shownValue(boards)}
            onValueChange={(value) => {
              if (value) control.show(choiceOf(value));
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label="Board on screen">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <CortexRow control={control} />
    </>
  );
}

function CortexRow({ control }: { control: DesktopBoardsControl }) {
  const { cortexUrl, list, signIn } = control.boards;
  // The page asking is Cortex's, so the app has its address; the first run is where it is set.
  if (!cortexUrl) return null;
  const signedOut = list.status === "signed-out";
  const waiting = signIn.status === "waiting";
  return (
    <SettingsRow
      id="board.desktop.cortex"
      title={
        <>
          Cortex{" "}
          <span className="ms-1 font-mono text-xs font-normal text-muted-foreground">{cortexHost(cortexUrl)}</span>
        </>
      }
      description="The app signs in to Cortex through your browser, where your passkey works, with a session of its own you can sign out under Sign-in & devices there."
      status={
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {waiting ? (
            <>
              <Spinner aria-hidden className="size-3.5" />
              <span>Waiting for your browser…</span>
            </>
          ) : signedOut ? (
            <Badge variant="warning" size="sm">
              Not signed in
            </Badge>
          ) : list.status === "ok" ? (
            <Badge variant="success" size="sm">
              Signed in
            </Badge>
          ) : list.status === "unreachable" ? (
            <Badge variant="error" size="sm">
              Can't be reached
            </Badge>
          ) : null}
          {signIn.status === "cancelled" ? <span>The sign-in was cancelled.</span> : null}
          {signIn.status === "expired" ? <span>The sign-in took too long.</span> : null}
          {signIn.status === "failed" && signIn.error ? <span>{signIn.error}</span> : null}
        </div>
      }
      control={
        waiting ? (
          <Button size="sm" variant="outline" onClick={control.cancelSignIn}>
            Cancel
          </Button>
        ) : signedOut ? (
          <Button size="sm" onClick={control.signIn}>
            <LogInIcon />
            Sign in
          </Button>
        ) : null
      }
    />
  );
}
