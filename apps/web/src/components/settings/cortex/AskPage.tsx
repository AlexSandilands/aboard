// Settings › Cortex on a device that can't manage it (ADR 0051): what that means, and one button to ask.
import { SIGN_OUT_PATH, type SessionInfo } from "@repo/contracts";
import { CheckIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { desktopBridge } from "~/lib/desktopBridge";
import { useOffline } from "~/state/connection";
import { useAskToManage } from "~/state/devices";
import { useSigningOut } from "~/hooks/useSigningOut";
import { SettingsGroup } from "../shell/settingsLayout";
import { SettingsScroller, SettingsTopBar } from "../shell/SettingsShell";
import { Orb } from "./look";
import { useCortexHome } from "./useCortex";

export function AskPage({ session }: { session: Pick<SessionInfo, "askedAt" | "managed"> }) {
  const home = useCortexHome();
  return (
    <>
      <SettingsTopBar page="cortex" />
      <SettingsScroller>
        <SettingsGroup>
          <div className="flex flex-col items-center gap-5 px-6 py-14 text-center">
            <Orb home={home.icon} size={72} />
            {session.managed ? <Ask asked={session.askedAt !== null} /> : <NobodyManages />}
          </div>
        </SettingsGroup>
      </SettingsScroller>
    </>
  );
}

function Ask({ asked }: { asked: boolean }) {
  const ask = useAskToManage();
  const offline = useOffline();
  return (
    <>
      <div className="space-y-1.5">
        <h2 className="text-base font-semibold">This device can&apos;t manage Cortex yet</h2>
        <p className="max-w-md text-sm text-muted-foreground">
          Your boards work as usual here. Machines, sign-in, boards and backups are changed from a device that can
          manage Cortex.
        </p>
      </div>
      {asked ? (
        <div className="space-y-2">
          <p role="status" className="flex items-center justify-center gap-2 text-sm font-medium">
            <CheckIcon aria-hidden className="size-4 text-success-foreground" />
            Asked
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            Your other devices show it now. Choose Allow on one that can manage Cortex, and this page opens by itself.
          </p>
          <Button size="sm" variant="ghost" busy={ask.isPending} disabled={offline} onClick={() => ask.mutate(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button size="sm" busy={ask.isPending} disabled={offline} onClick={() => ask.mutate(true)}>
          Ask to manage Cortex
        </Button>
      )}
    </>
  );
}

/** The last device that could signed out: there is nobody to ask, and the next browser to sign in gets it. */
function NobodyManages() {
  const offline = useOffline();
  const { busy, onSubmit } = useSigningOut();
  // The app never gets it by signing in, whichever browser says yes to it (ADR 0051).
  const app = desktopBridge() !== null;
  return (
    <>
      <div className="space-y-1.5">
        <h2 className="text-base font-semibold">No device can manage Cortex now</h2>
        <p className="max-w-md text-sm text-muted-foreground">
          {app
            ? "The next browser to sign in can. Sign in to Cortex in a browser, after signing out there if you're signed in, then allow this app from it."
            : "The next browser to sign in can. To make it this one, sign out here and sign in again."}
        </p>
      </div>
      {app ? null : (
        <form method="post" action={SIGN_OUT_PATH} onSubmit={onSubmit}>
          <Button type="submit" size="sm" busy={busy} disabled={offline}>
            Sign out
          </Button>
        </form>
      )}
    </>
  );
}
