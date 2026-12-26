import type { ManageAsk } from "@repo/contracts";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { useOffline } from "~/state/connection";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useAnswerAsk } from "~/state/devices";

/** A device that asks to manage Cortex, with its answers: at the top of the devices page, and in the bell. */
export function ManageAskRow({
  ask,
  icon,
  className,
}: {
  ask: Pick<ManageAsk, "id" | "name" | "signedInAt">;
  icon: ReactNode;
  className?: string;
}) {
  const answer = useAnswerAsk();
  const offline = useOffline();
  const answering = answer.isPending ? answer.variables.allow : null;
  const held = offline || answering !== null;
  return (
    <div
      role="group"
      aria-label={`${ask.name} asks to manage Cortex`}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-primary/25 bg-primary/8 px-3 py-2.5",
        className,
      )}
    >
      {icon}
      <div className="min-w-40 flex-1">
        <p className="text-sm font-medium break-words">{ask.name} asks to manage Cortex</p>
        <p className="text-xs text-muted-foreground">
          Signed in {formatRelativeTimeLabel(ask.signedInAt)}. Only allow it if this is you.
        </p>
      </div>
      <div className="ms-auto flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          busy={answering === false}
          disabled={held}
          onClick={() => answer.mutate({ ask, allow: false })}
        >
          Not now
        </Button>
        <Button size="sm" busy={answering === true} disabled={held} onClick={() => answer.mutate({ ask, allow: true })}>
          Allow
        </Button>
      </div>
    </div>
  );
}
