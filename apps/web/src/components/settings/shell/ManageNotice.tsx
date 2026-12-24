import { LockIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useCantManage } from "~/state/queries";
import { useOpenSettings } from "./settingsNavigation";

/**
 * Why Sail's settings are switched off on a device that can't manage Cortex (ADR 0051), with the way to where it asks.
 * Nothing on one that can. `children` says what still works here.
 */
export function ManageNotice({ children, className }: { children: ReactNode; className?: string }) {
  const openSettings = useOpenSettings();
  if (!useCantManage()) return null;
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-muted/40 px-3 py-2.5 sm:px-4",
        className,
      )}
    >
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
