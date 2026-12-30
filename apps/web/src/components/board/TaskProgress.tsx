import type { StepStatus, TaskSummary } from "@repo/contracts";
import { cn } from "~/lib/utils";

// Adapted from T3 Code's TaskSegments (ComposerTasksBadge.tsx), MIT — see NOTICE.
const MAX_SEGMENTS = 12;

const SEGMENT_TONE: Record<StepStatus, string> = {
  done: "bg-success",
  in_progress: "bg-primary",
  blocked: "bg-warning",
  skipped: "bg-muted-foreground/40 light:bg-muted-foreground/70",
  todo: "bg-muted-foreground/25 light:bg-muted-foreground/42",
};

/** Per-step segments for short plans, one continuous done-fraction bar for long ones. */
export function TaskSegments({
  steps,
  done,
  total,
}: {
  steps: ReadonlyArray<StepStatus>;
  done: number;
  total: number;
}) {
  if (steps.length > MAX_SEGMENTS) {
    const percent = total > 0 ? Math.round((done / total) * 100) : 0;
    return (
      <span
        aria-hidden
        className="relative flex h-[3px] w-16 shrink-0 overflow-hidden rounded-full bg-muted-foreground/25 light:bg-muted-foreground/42"
      >
        <span className="h-full rounded-full bg-success" style={{ width: `${percent}%` }} />
      </span>
    );
  }
  return (
    <span aria-hidden className={cn("flex shrink-0 items-center gap-0.5", steps.length > 6 ? "w-16" : "w-10")}>
      {steps.map((status, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- segments are positional; a step's index is its identity here
        <span key={index} className={cn("h-[3px] min-w-0 flex-1 rounded-full", SEGMENT_TONE[status])} />
      ))}
    </span>
  );
}

/** Whether a card has the line below: a plan, or a hint that one is missing. */
export const hasProgressLine = (task: TaskSummary): boolean =>
  task.progress.total > 0 || (task.status === "backlog" && !task.manual);

/**
 * The plan's line: segments, `done/total` and the current step, or a hint that a backlog task has no plan (not on a
 * manual task, which needs none).
 */
export function TaskProgressLine({ task }: { task: TaskSummary }) {
  if (!hasProgressLine(task)) return null;
  if (task.progress.total === 0) return <div className="truncate text-xs text-faint-60">No plan yet</div>;
  const step = task.currentStep;
  return (
    <ProgressLine
      steps={task.stepStatuses}
      {...task.progress}
      step={step?.title}
      hint={step ? `${step.phaseTitle} › ${step.title}` : undefined}
    />
  );
}

/** The line itself, for a task or an example of one. */
export function ProgressLine({
  steps,
  done,
  total,
  step,
  hint,
}: {
  steps: ReadonlyArray<StepStatus>;
  done: number;
  total: number;
  step?: string | undefined;
  hint?: string | undefined;
}) {
  return (
    <div className="flex h-4 min-w-0 items-center gap-1.5 text-xs">
      <TaskSegments steps={steps} done={done} total={total} />
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {done}/{total}
      </span>
      {step ? (
        // Not `truncate`, whose text counts in full towards the narrowest this can be: beside other parts of a card it
        // gets as narrow as the bar and the count, and no narrower.
        <span className="line-clamp-1 min-w-0 flex-1 break-all text-secondary-label" title={hint}>
          {step}
        </span>
      ) : null}
    </div>
  );
}
