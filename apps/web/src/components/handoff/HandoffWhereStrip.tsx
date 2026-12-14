import { taskLabel } from "@repo/contracts";
import { TriangleAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { MoveStripControl, RunOnStripControl, useRunOnStripShown, type MovePick } from "~/components/task/RunOn";
import type { LaunchStatus } from "~/components/task/runOn.logic";
import { InfoHover } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { usePullBack } from "~/state/mutations";
import { ComposerStrip } from "./T3LaunchPickers";

type StripTask = Parameters<typeof RunOnStripControl>[0]["task"];

/**
 * The strip under a hand-off window's composer, saying where the work runs in reading order: the machine (saved onto
 * the task, so outlined), then the folder and the branch (this launch only, so plain). The line under the row shows
 * only for a warning or an error, or while the board checks whether a started task can move. For a session that
 * writes code on a started task, `move` makes the machine chip pick where this session runs, which moves the task
 * there at launch (#234). `info` sits behind an info button at the end of the row: how the launch opens, which
 * matters once and would otherwise take a line under every window.
 */
export function HandoffWhereStrip({
  runOnTask,
  status,
  move,
  info,
  children,
}: {
  /** The task whose machine the strip picks; absent where there's no choice (an epic, a PR fix). */
  runOnTask?: StripTask | undefined;
  status: LaunchStatus | null;
  move?: MovePick | undefined;
  /** The folder and branch pickers in order, with a WhereStripSeparator between them. */
  children?: ReactNode;
  /** How the launch opens (a terminal, SSH and tmux on a machine), shown on hover of an info button. */
  info?: ReactNode;
}) {
  const shown = useRunOnStripShown(runOnTask);
  const tone = status && status.level !== "checking" ? status.level : undefined;
  const moving = !!runOnTask && !!move?.offered;
  return (
    <ComposerStrip className="flex-col items-stretch gap-1">
      <div data-where-strip className="flex min-w-0 flex-wrap items-center gap-y-1">
        {runOnTask && (moving || shown) ? (
          <>
            {moving ? (
              <MoveStripControl
                task={runOnTask}
                move={move}
                tone={move.moveTo ? tone : undefined}
                checking={status?.level === "checking"}
              />
            ) : (
              <RunOnStripControl task={runOnTask} tone={tone} />
            )}
            {children ? <WhereStripSeparator /> : null}
          </>
        ) : null}
        {children}
        {info ? (
          <span className="ms-0.5 inline-flex">
            <InfoHover label="How this session opens">{info}</InfoHover>
          </span>
        ) : null}
      </div>
      {status ? <StripStatus status={status} task={runOnTask} /> : null}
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

function StripStatus({ status, task }: { status: LaunchStatus; task: StripTask | undefined }) {
  const [confirm, setConfirm] = useState(false);
  const takeBack = status.takeBack && task ? status.takeBack : null;
  return (
    <>
      <p
        role={status.level === "error" ? "alert" : "status"}
        className={cn(
          "flex items-start gap-1.5 px-1.5 text-xs leading-relaxed",
          status.level === "error"
            ? "text-destructive-foreground"
            : status.level === "warning"
              ? "text-warning-foreground"
              : "text-muted-foreground",
        )}
      >
        {status.level === "checking" ? (
          <Spinner size="sm" className="mt-0.5 shrink-0" />
        ) : (
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        )}
        <span>
          <span className="font-medium">{status.headline}</span> <span className="opacity-85">{status.detail}</span>
          {takeBack && !confirm ? (
            <Button
              variant="destructive-outline"
              size="xs"
              className="ms-1 align-middle"
              onClick={() => setConfirm(true)}
            >
              Take back without {takeBack.machineName}…
            </Button>
          ) : null}
        </span>
      </p>
      {takeBack && confirm && task ? (
        <TakeBackConfirm task={task} machineName={takeBack.machineName} onCancel={() => setConfirm(false)} />
      ) : null}
    </>
  );
}

/**
 * The task panel's take-back confirm, here where the move was refused: the same words, and the same forced pull-back.
 * Once the task is back, the window checks the move again from this machine.
 */
function TakeBackConfirm({
  task,
  machineName,
  onCancel,
}: {
  task: StripTask;
  machineName: string;
  onCancel: () => void;
}) {
  const label = taskLabel(task);
  // A refusal is toasted by the mutation, as from the panel.
  const pullBack = usePullBack(task.id);
  return (
    <div className="mx-1.5 mb-1 max-w-80 space-y-2 rounded-lg border border-border bg-popover p-3 text-xs leading-relaxed">
      <p className="font-medium text-foreground">
        Take {label} back without {machineName}?
      </p>
      <p className="text-muted-foreground">
        What {machineName}&apos;s agent did since it was last reached isn&apos;t applied here. Once {machineName} is
        back, its agent is stopped, its work goes to the branch it was on, and what it did meanwhile goes in the
        Logbook.
      </p>
      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="xs" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="destructive" size="xs" disabled={pullBack.isPending} onClick={() => pullBack.mutate(true)}>
          {pullBack.isPending ? <Spinner size="xs" /> : null}
          Take back
        </Button>
      </div>
    </div>
  );
}
