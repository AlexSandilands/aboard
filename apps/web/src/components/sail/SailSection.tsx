import { canRetryRun, needsApproval, type AttentionReason, type SailRun, type TaskDetail } from "@repo/contracts";
import { ChevronRightIcon, RotateCwIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";
import { AttentionIcon } from "~/components/board/attention";
import { isWebUrl } from "~/components/task/links.logic";
import { SailFlags } from "~/components/task/SailFlags";
import { TaskSection } from "~/components/task/TaskSection";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { formatElapsedDurationLabel, formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useDismissSailRun, useRetrySailRun } from "~/state/mutations";
import { useSailOverview, useSailRuns } from "~/state/queries";
import { useDialogs, useTaskPanelPrefs } from "~/state/ui";
import { FlagRetryButton } from "./FlagRetryButton";
import { gateNotice } from "./gate.logic";
import { pausedForRun } from "./health.logic";
import { DetailLink, RunMachineBadge, SessionValue } from "./RunHistoryRow";
import { threadLinkLabel } from "./runHistory.logic";
import {
  automationTitle,
  dismissableRun,
  formatCost,
  retryTitle,
  runStatusLabel,
  runStatusVariant,
  summaryRun,
  visibleRuns,
} from "./sail.logic";
import { RunReviewerLabel } from "./RunReviewerLabel";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { useReadOnly } from "~/state/connection";

/**
 * The task's one Sail section: what Sail may do with it (SailFlags), the flag it put on the task, and
 * the runs it has made, newest first: what it did, how it ran, where to follow it and what it cost. An epic has no
 * flags of its own, and neither does a task for a person, so their panels show the section only once Sail has
 * run on them (`sectionApplies`).
 */
export function SailSection({ task }: { task: TaskDetail }) {
  const runs = useSailRuns({ taskId: task.id }).data ?? [];
  const overview = useSailOverview().data;
  const automations = overview?.automations ?? [];
  const epic = task.kind === "epic";
  // Newest first. The run Dismiss belongs to is what the card and the collapsed header point at, so it is shown first.
  const { run: shown, flagged: shownFlagged } = summaryRun(runs, task.attention);
  const flag = dismissableRun(runs, task.attention);
  const flagged = task.attention.find((a) => a.kind === "sail");
  return (
    <TaskSection
      title="Sail"
      summary={
        shown ? (
          <Badge
            variant={shownFlagged ? (flagged?.severity ?? "warning") : runStatusVariant(shown.status, shown.deferred)}
            size="sm"
            title={automationTitle(automations, shown.automation)}
          >
            {shownFlagged ? "Needs attention" : runStatusLabel(shown)}
          </Badge>
        ) : needsApproval(task) ? (
          <Badge variant="warning" size="sm">
            Needs approval
          </Badge>
        ) : undefined
      }
    >
      <Approval task={task} />
      {epic || task.manual ? null : (
        <EditingControls>
          <SailFlags task={task} />
        </EditingControls>
      )}
      {flag && flagged ? <FlagNotice task={task} runId={flag.id} reason={flagged} /> : null}
      {runs.length === 0 ? null : (
        // Keyed by task, so Show older starts closed on each task while the fold choice carries over.
        <RunList
          key={task.id}
          runs={runs}
          attention={task.attention}
          title={(run) => automationTitle(automations, run.automation)}
          retryable={(run) => canRetryRun(run, runs) && !pausedForRun(overview?.autoPaused, run)}
        />
      )}
    </TaskSection>
  );
}

/**
 * That the task needs approval and where it came from, or how it was approved. There is no button for it: turning Sail
 * on, moving it to Planned or starting it is what approves it. One Sail is already on for links to the window that lists
 * it with the others that wait (ADR 0053).
 */
function Approval({ task }: { task: TaskDetail }) {
  const notice = gateNotice(task);
  if (!notice) return null;
  if (!notice.needed) {
    return (
      <p className="px-1.5 pb-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {notice.text},{" "}
        <time dateTime={notice.at} title={new Date(notice.at).toLocaleString()}>
          {formatRelativeTimeLabel(notice.at)}
        </time>
        {notice.go && `. ${notice.go}`}
      </p>
    );
  }
  return (
    <div className="mx-1.5 mb-1.5 flex min-w-0 flex-col items-start gap-1 rounded-md border border-warning/30 bg-warning/6 p-2 text-xs">
      <Badge variant="warning" size="sm">
        Needs approval
      </Badge>
      <p className="text-muted-foreground [overflow-wrap:anywhere]">{notice.text}</p>
      {notice.listed ? (
        <Button size="xs" variant="outline" onClick={() => useDialogs.getState().openStartTasks()}>
          Show tasks waiting to start
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The runs under a "Runs · N" toggle that folds them away (for every task), and capped at the latest few until Show
 * older. Runs that need you, in flight or behind the flag, show either way.
 */
function RunList({
  runs,
  attention,
  title,
  retryable,
}: {
  runs: SailRun[];
  attention: TaskDetail["attention"];
  title: (run: SailRun) => string;
  retryable: (run: SailRun) => boolean;
}) {
  const folded = useTaskPanelPrefs((s) => s.runsFolded);
  const setFolded = useTaskPanelPrefs((s) => s.setRunsFolded);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const { shown, hiddenCount, olderCount } = visibleRuns(runs, attention, { folded, expanded });
  const toggleLabel = expanded ? "Show fewer" : `Show ${hiddenCount} older`;
  return (
    <div className="flex flex-col px-1.5">
      <button
        type="button"
        aria-expanded={!folded}
        aria-controls={listId}
        title={folded ? "Show the runs" : "Fold the runs away; runs that need you still show"}
        onClick={() => setFolded(!folded)}
        className="flex h-6 w-fit cursor-pointer items-center gap-1 rounded-md px-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRightIcon aria-hidden className={cn("size-3 shrink-0 transition-transform", !folded && "rotate-90")} />
        Runs
        <span className="tabular-nums text-muted-foreground/70">· {runs.length}</span>
        {folded && hiddenCount > 0 ? (
          <span className="normal-case tracking-normal text-muted-foreground/70">({hiddenCount} hidden)</span>
        ) : null}
      </button>
      <ul id={listId} className="flex flex-col gap-1">
        {shown.map((run) => (
          <RunRow key={run.id} run={run} title={title(run)} retryable={retryable(run)} />
        ))}
      </ul>
      {!folded && olderCount > 0 ? (
        <Button
          size="xs"
          variant="ghost"
          className="w-fit text-muted-foreground"
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
        >
          {toggleLabel}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The flag Sail put on the task, with Retry when its run can be tried again (as on the flag at the top of the
 * panel) and a Dismiss for when the user has dealt with it. Unlike Retry, Dismiss redoes nothing: the run stays as it
 * was, so it can't repeat an action that already took effect.
 */
function FlagNotice({ task, runId, reason }: { task: TaskDetail; runId: string; reason: AttentionReason }) {
  const { mutate: dismiss } = useDismissSailRun(task.id);
  const readOnly = useReadOnly();
  return (
    <div className="mx-1.5 mb-1.5 flex min-w-0 items-start gap-2 rounded-md border border-border/60 bg-card/40 p-2 text-xs">
      <AttentionIcon severity={reason.severity} className="mt-0.5" />
      <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{reason.message}</span>
      <FlagRetryButton task={task} />
      <Button
        size="xs"
        variant="outline"
        disabled={readOnly}
        title="Clear this flag without retrying: nothing is redone"
        onClick={() => dismiss(runId)}
      >
        <XIcon />
        Dismiss
      </Button>
    </div>
  );
}

/** Web URLs and T3 Code deep links; a runner's thread URL is shown as a link only if it is one of those. */
const isOpenable = (url: string) => isWebUrl(url) || url.startsWith("t3code://");

function RunRow({ run, title, retryable }: { run: SailRun; title: string; retryable: boolean }) {
  const cost = formatCost(run.costUsd);
  const at = run.finishedAt ?? run.startedAt ?? run.createdAt;
  return (
    <li className="flex flex-col gap-0.5 rounded-md px-1 py-1">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <Badge variant={runStatusVariant(run.status, run.deferred)} size="sm">
          {runStatusLabel(run)}
        </Badge>
        <span className="min-w-0 truncate font-medium text-foreground/90">{title}</span>
        <RunReviewerLabel run={run} />
        <RunMachineBadge run={run} />
        <span className="ms-auto shrink-0 tabular-nums text-secondary-label" title={new Date(at).toLocaleString()}>
          {formatElapsedDurationLabel(at)}
        </span>
        {/* What you can do sits on the header line, as in Runs; what it can open is a link on the line below. */}
        {retryable ? <RetryButton runId={run.id} title={retryTitle(run)} /> : null}
      </div>
      {run.summary ? <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{run.summary}</p> : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
        {run.runner ? <span>{run.runner}</span> : null}
        {run.threadUrl && isOpenable(run.threadUrl) ? (
          <DetailLink href={run.threadUrl} label={threadLinkLabel(run.threadUrl)} />
        ) : null}
        {run.sessionId ? <SessionValue sessionId={run.sessionId} /> : null}
        {cost ? <span className="tabular-nums">{cost}</span> : null}
        {run.exitCode !== null ? <span className="tabular-nums">exit {run.exitCode}</span> : null}
      </div>
      {run.error ? <p className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">{run.error}</p> : null}
      {run.detail ? (
        <details className="text-2xs text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            {run.dryRun ? "What it would run" : "Output"}
          </summary>
          <pre className="mt-1 max-h-48 overflow-auto rounded-md bg-muted/60 px-2 py-1.5 font-mono whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/85">
            {run.detail}
          </pre>
        </details>
      ) : null}
    </li>
  );
}

/** Frees the run's work for the engine's next pass, which acts again if there is still work to do. */
function RetryButton({ runId, title }: { runId: string; title: string }) {
  const retry = useRetrySailRun();
  const readOnly = useReadOnly();
  return (
    <Button
      size="xs"
      variant="ghost"
      className="-my-0.5 shrink-0"
      busy={retry.isPending}
      disabled={readOnly}
      title={title}
      onClick={() => retry.mutate(runId)}
    >
      <RotateCwIcon />
      Retry
    </Button>
  );
}
