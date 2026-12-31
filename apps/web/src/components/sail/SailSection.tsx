import { canRetryRun, type SailRun, type TaskDetail } from "@repo/contracts";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  ClockIcon,
  RotateCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { Fragment, useId, useState, type ReactNode } from "react";
import { isWebUrl } from "~/components/task/links.logic";
import { ADD_ROW, IN_LINE, OneRow, PartHeading, type RowTone } from "~/components/shared/OneRow";
import { SailFlags } from "~/components/task/SailFlags";
import { asksWhyNotStarting } from "~/components/task/notStarting.logic";
import { TaskSection } from "~/components/task/TaskSection";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { formatElapsedDurationLabel, formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useRetrySailRun } from "~/state/mutations";
import { useNotStarting, useSailOverview, useSailRuns } from "~/state/queries";
import { useTaskPanelPrefs } from "~/state/ui";
import { gateNotice } from "./gate.logic";
import { ShowWaitingButton } from "./ShowWaitingButton";
import { pausedForRun } from "./health.logic";
import { DetailLink, RunMachineBadge, SessionValue } from "./RunHistoryRow";
import { threadLinkLabel } from "./runHistory.logic";
import {
  automationTitle,
  formatCost,
  retryTitle,
  runStatusLabel,
  runStatusVariant,
  dismissableRun,
  visibleRuns,
} from "./sail.logic";
import { RunReviewerLabel } from "./RunReviewerLabel";
import { useReadOnly } from "~/state/connection";

/**
 * The task's one Sail section: what Sail may do with it (SailFlags), its approval, and
 * the runs it has made, newest first: what it did, how it ran, where to follow it and what it cost. An epic has no
 * flags of its own, and neither does a task for a person, so their panels show the section only once Sail has
 * run on them (`sectionApplies`).
 */
export function SailSection({ task }: { task: TaskDetail }) {
  const runs = useSailRuns({ taskId: task.id }).data ?? [];
  const overview = useSailOverview().data;
  const automations = overview?.automations ?? [];
  const epic = task.kind === "epic";
  const flagged = dismissableRun(runs, task.attention) !== null;
  const notice = gateNotice(task);
  const approved = notice && !notice.needed ? notice : null;
  const notStarting = useNotStarting(task.id, asksWhyNotStarting(task));
  const summary = flagged
    ? "Needs attention"
    : notice?.needed
      ? "Needs approval"
      : notStarting
        ? "Not starting yet"
        : null;
  return (
    <TaskSection
      title="Sail"
      summary={summary}
      actions={
        approved ? (
          <span
            className="flex items-center gap-1 pe-1.5 text-xs"
            title={`${approved.text}, ${new Date(approved.at).toLocaleString()}`}
          >
            <CircleCheckIcon aria-hidden className="size-3.5 text-success" />
            Approved <time dateTime={approved.at}>{formatRelativeTimeLabel(approved.at)}</time>
            <span className="sr-only">{approved.text}</span>
          </span>
        ) : null
      }
    >
      {notice?.needed ? (
        <OneRow icon={<ShieldAlertIcon />} tone="warning" name="Needs approval" detail={notice.text}>
          {notice.listed ? <ShowWaitingButton /> : null}
        </OneRow>
      ) : null}
      {epic || task.manual ? null : <SailFlags task={task} notStarting={notStarting} />}
      {runs.length === 0 ? null : (
        <RunList
          key={task.id}
          runs={runs}
          first={epic || task.manual}
          attention={task.attention}
          title={(run) => automationTitle(automations, run.automation)}
          retryable={(run) => canRetryRun(run, runs) && !pausedForRun(overview?.autoPaused, run)}
        />
      )}
      {(epic || task.manual) && runs.length === 0 ? <p className={cn(IN_LINE, "text-xs")}>No runs</p> : null}
    </TaskSection>
  );
}

/** Web URLs and T3 Code deep links; a runner's thread URL is shown as a link only if it is one of those. */
const isOpenable = (url: string) => isWebUrl(url) || url.startsWith("t3code://");

/**
 * The runs under a "Runs" heading that folds them away (for every task), and capped at the latest few until Show older.
 * Runs that need you, in flight or behind the flag, show either way.
 */
function RunList({
  runs,
  first,
  attention,
  title,
  retryable,
}: {
  runs: SailRun[];
  first: boolean;
  attention: TaskDetail["attention"];
  title: (run: SailRun) => string;
  retryable: (run: SailRun) => boolean;
}) {
  const folded = useTaskPanelPrefs((s) => s.runsFolded);
  const setFolded = useTaskPanelPrefs((s) => s.setRunsFolded);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const { shown, hiddenCount, olderCount } = visibleRuns(runs, attention, { folded, expanded });
  return (
    <>
      <PartHeading
        title="Runs"
        count={runs.length}
        first={first}
        open={!folded}
        onToggle={() => setFolded(!folded)}
        controls={listId}
        end={folded && hiddenCount > 0 && shown.length > 0 ? <span>{hiddenCount} folded away</span> : null}
      />
      <ul id={listId}>
        {shown.map((run) => (
          <li key={run.id}>
            <RunRow run={run} title={title(run)} retryable={retryable(run)} />
          </li>
        ))}
      </ul>
      {!folded && olderCount > 0 ? (
        <button type="button" aria-controls={listId} onClick={() => setExpanded(!expanded)} className={ADD_ROW}>
          <span className="col-start-2 text-xs">{expanded ? "Show fewer" : `Show ${hiddenCount} older`}</span>
        </button>
      ) : null}
    </>
  );
}

function runLook(run: SailRun): { icon: ReactNode; tone: RowTone } {
  switch (runStatusVariant(run.status, run.deferred)) {
    case "error":
      return { icon: <CircleXIcon />, tone: "error" };
    case "success":
      return { icon: <CircleCheckIcon />, tone: "success" };
    case "warning":
      return { icon: <ClockIcon />, tone: "warning" };
    case "info":
      return run.status === "running"
        ? { icon: <Spinner size="sm" />, tone: "info" }
        : { icon: <CircleDashedIcon />, tone: "info" };
    default:
      return { icon: <CircleSlashIcon />, tone: "muted" };
  }
}

/** One run. What the row leaves out (cost, session, output) opens under it. */
function RunRow({ run, title, retryable }: { run: SailRun; title: string; retryable: boolean }) {
  const retry = useRetrySailRun();
  const readOnly = useReadOnly();
  const [open, setOpen] = useState(false);
  const at = run.finishedAt ?? run.startedAt ?? run.createdAt;
  const cost = formatCost(run.costUsd);
  const label = runStatusLabel(run);
  // Done and Failed are what the icon says; any other state is said in words too.
  const plain = label === "Done" || label === "Failed";
  const facts: Array<[string, ReactNode]> = [["Status", label]];
  if (run.error && run.summary) facts.push(["Doing", run.summary]);
  if (run.runner) facts.push(["Runner", run.runner]);
  if (cost) facts.push(["Cost", cost]);
  if (run.exitCode !== null) facts.push(["Exit code", run.exitCode]);
  if (run.sessionId) facts.push(["Session", <SessionValue key="session" sessionId={run.sessionId} />]);
  if (run.threadUrl && isOpenable(run.threadUrl))
    facts.push(["Thread", <DetailLink key="thread" href={run.threadUrl} label={threadLinkLabel(run.threadUrl)} />]);
  facts.push(["When", new Date(at).toLocaleString()]);
  return (
    <OneRow
      {...runLook(run)}
      name={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="sr-only">{label}: </span>
          {title}
          <RunReviewerLabel run={run} />
          <RunMachineBadge run={run} />
        </span>
      }
      detail={run.error ?? [plain ? null : label, run.summary].filter(Boolean).join(" · ")}
      detailTone={run.error ? "error" : "muted"}
      expanded={open}
      target={{ onClick: () => setOpen(!open) }}
      end={
        <>
          {retryable ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={`Retry ${title}`}
              busy={retry.isPending}
              disabled={readOnly}
              title={retryTitle(run)}
              onClick={() => retry.mutate(run.id)}
            >
              <RotateCwIcon />
            </Button>
          ) : null}
          <span className="tabular-nums" title={new Date(at).toLocaleString()}>
            {formatElapsedDurationLabel(at)}
          </span>
        </>
      }
    >
      {open ? (
        <div className="space-y-2 pt-0.5 text-xs text-muted-foreground">
          <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
            {facts.map(([term, value]) => (
              <Fragment key={term}>
                <dt>{term}</dt>
                <dd className="text-foreground/85 wrap-anywhere">{value}</dd>
              </Fragment>
            ))}
          </dl>
          {run.detail ? (
            <pre
              aria-label={run.dryRun ? "What it would run" : "Output"}
              className="max-h-48 overflow-auto rounded-md bg-muted/60 px-2 py-1.5 font-mono whitespace-pre-wrap wrap-anywhere text-foreground/85"
            >
              {run.detail}
            </pre>
          ) : null}
        </div>
      ) : null}
    </OneRow>
  );
}
