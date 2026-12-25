import { LogInIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { SettingsRow } from "~/components/settings/shell/settingsLayout";
import { useSessionInfo } from "~/state/queries";
import { cortexHost } from "./desktopBoards.logic";
import type { DesktopBoardsControl } from "./useDesktopBoards";

/** Settings › General › Desktop app's Cortex row: whether the app is signed in to it (docs/features/desktop.md#boards-on-a-cortex). */
export function CortexRow({ control }: { control: DesktopBoardsControl }) {
  const { cortexUrl, list, signIn } = control.boards;
  const session = useSessionInfo().data;
  // The page asking is Cortex's, so the app has its address; the first run is where it is set.
  if (!cortexUrl) return null;
  const signedOut = list.status === "signed-out";
  const waiting = signIn.status === "waiting";
  // Cortex on this computer has no sign-in: its address is all there is to say, unless the app asks for one anyway.
  const signsIn = signedOut || waiting || (session !== undefined && session.signIn !== "local");
  return (
    <SettingsRow
      id="board.desktop.cortex"
      title={
        <>
          Cortex{" "}
          <span className="ms-1 font-mono text-xs font-normal text-muted-foreground">{cortexHost(cortexUrl)}</span>
        </>
      }
      description={signsIn ? "The app signs in through your browser, where your passkey works." : undefined}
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
          ) : list.status === "ok" && signsIn ? (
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
