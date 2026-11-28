import { TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { RunOnStripControl, useRunOnStripShown } from "~/components/task/RunOn";
import type { LaunchStatus } from "~/components/task/runOn.logic";
import { cn } from "~/lib/utils";
import { ComposerStrip } from "./T3LaunchPickers";

type StripTask = Parameters<typeof RunOnStripControl>[0]["task"];

/**
 * The strip under a hand-off window's composer, saying where the work runs in reading order: the machine (saved onto
 * the task, so outlined), then the folder and the branch (this launch only, so plain). The line under the row shows
 * only for a warning or an error.
 */
export function HandoffWhereStrip({
  runOnTask,
  status,
  children,
}: {
  /** The task whose machine the strip picks; absent where there's no choice (an epic, a PR fix). */
  runOnTask?: StripTask | undefined;
  status: LaunchStatus | null;
  /** The folder and branch pickers in order, with a WhereStripSeparator between them. */
  children?: ReactNode;
}) {
  const machine = useRunOnStripShown(runOnTask);
  return (
    <ComposerStrip className="flex-col items-stretch gap-1">
      <div data-where-strip className="flex min-w-0 flex-wrap items-center gap-y-1">
        {runOnTask && machine ? (
          <>
            <RunOnStripControl task={runOnTask} tone={status?.level} />
            {children ? <WhereStripSeparator /> : null}
          </>
        ) : null}
        {children}
      </div>
      {status ? <StripStatus status={status} /> : null}
    </ComposerStrip>
  );
}

/** The › between the strip's pickers, read in order: machine › folder › branch. */
export function WhereStripSeparator() {
  return (
    <span aria-hidden className="px-0.5 text-xs text-muted-foreground/45">
      ›
    </span>
  );
}

function StripStatus({ status }: { status: LaunchStatus }) {
  return (
    <p
      role={status.level === "error" ? "alert" : "status"}
      className={cn(
        "flex items-start gap-1.5 px-1.5 text-xs leading-relaxed",
        status.level === "error" ? "text-destructive-foreground" : "text-warning-foreground",
      )}
    >
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <span className="font-medium">{status.headline}</span> <span className="opacity-85">{status.detail}</span>
      </span>
    </p>
  );
}
