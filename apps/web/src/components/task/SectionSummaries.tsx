import type { AppSettings, T3IntegrationStatus, TaskDetail } from "@repo/contracts";

import { SessionChip, ThreadButton } from "~/components/board/CardLinks";
import type { LinkGroups } from "./links.logic";
import { SESSION_CHIP_LIMIT } from "./sections.logic";
import { StepSegments } from "./StepVisuals";

/**
 * The rich versions of a collapsed section's one-line summary (see `summarizeSection` for the text they stand in
 * for). A section passes one to TaskSection only when there is something to show, so that falls back to the plain
 * text ("None", "Not reviewed yet", ...) otherwise.
 */

/** What is left out of a capped list of chips. */
function More({ count, label }: { count: number; label: string }) {
  if (count === 0) return null;
  return (
    <span className="shrink-0 px-0.5 text-xs font-medium text-muted-foreground tabular-nums" title={label}>
      +{count}
    </span>
  );
}

/**
 * One button per row of the expanded Sessions section: each thread and each session that isn't folded into one, with
 * its status dot and the menu a card's chip has. Sessions folded into a thread stay in its menu in the expanded row,
 * so they aren't repeated here. A thread's button just opens it in T3 Code.
 */
export function SessionsSummary({
  rows,
  taskId,
  t3,
  settings,
}: {
  rows: LinkGroups["sessionRows"];
  taskId: string;
  t3: T3IntegrationStatus;
  settings: AppSettings | undefined;
}) {
  const shown = rows.slice(0, SESSION_CHIP_LIMIT);
  const hidden = rows.length - shown.length;
  return (
    <>
      {shown.map((link) =>
        link.kind === "t3_thread" ? (
          <ThreadButton key={link.id} link={link} t3={t3} settings={settings} />
        ) : (
          <SessionChip key={link.id} taskId={taskId} link={link} />
        ),
      )}
      <More count={hidden} label={`${hidden} more ${hidden === 1 ? "session" : "sessions"}`} />
    </>
  );
}

/** The step bar (grey to-do, blue current, green done) with the count beside it. */
export function PlanSummary({ task }: { task: TaskDetail }) {
  const { done, total } = task.progress;
  return (
    <>
      <StepSegments statuses={task.stepStatuses} className="w-16" />
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        {done}/{total}
      </span>
      {task.currentStep ? (
        <span className="min-w-0 truncate text-xs text-muted-foreground/80">
          {task.currentStep.index} {task.currentStep.title}
        </span>
      ) : null}
    </>
  );
}
