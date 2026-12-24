import { LockIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useManageState, useSessionInfo } from "~/state/queries";
import { useOpenSettings } from "./settingsNavigation";

const BAND = "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-muted/40 px-3 py-2.5 sm:px-4";

/** In place of what only a device that can manage Cortex has or changes, when the server couldn't be asked if this can. */
export function ManageUnread({ className }: { className?: string }) {
  const session = useSessionInfo();
  return (
    <div role="alert" className={cn(BAND, className)}>
      <p className="min-w-0 flex-1 basis-48 text-sm text-muted-foreground">
        <span className="text-foreground">Couldn&apos;t check whether this device can manage Cortex.</span>{" "}
        {session.error?.message}
      </p>
      <Button size="xs" variant="outline" disabled={session.isFetching} onClick={() => void session.refetch()}>
        Try again
      </Button>
    </div>
  );
}

/**
 * Why Sail's settings are switched off on a device that can't manage Cortex (ADR 0051), with the way to where it asks.
 * Nothing on one that can. `children` says what still works here.
 */
export function ManageNotice({ children, className }: { children: ReactNode; className?: string }) {
  const openSettings = useOpenSettings();
  const manages = useManageState();
  if (manages === "unread") return <ManageUnread className={className} />;
  if (manages !== "no") return null;
  return (
    <div className={cn(BAND, className)}>
      <LockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 basis-48 text-sm text-muted-foreground">
        <span className="text-foreground">This device can&apos;t manage Cortex.</span> {children}
      </p>
      <Button size="xs" variant="outline" onClick={() => openSettings("cortex")}>
        Ask to manage it
      </Button>
    </div>
  );
}
