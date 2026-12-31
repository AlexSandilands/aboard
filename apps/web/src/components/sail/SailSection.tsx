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
import { useId, useState, type ReactNode } from "react";
import { flaggedReview, splitRuns } from "~/components/review/rounds.logic";
import { ADD_ROW, IN_LINE, OneRow, PartHeading, type RowTone } from "~/components/shared/OneRow";
import { SailFlags } from "~/components/task/SailFlags";
import { asksWhyNotStarting } from "~/components/task/notStarting.logic";
import { TaskSection } from "~/components/task/TaskSection";
import { useReviewsShown } from "~/components/task/useSectionRuns";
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
import { RunDetails } from "./RunDetails";
import { RunMachineBadge } from "./RunHistoryRow";
import {
  automationTitle,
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
 * the runs it has made, newest first: what it did, how it ran, where to follow it and what it cost. Its reviews of the
 * task's pull requests are in the Reviews section instead, unless that is hidden (`splitRuns`). An epic has no
 * flags of its own, and neither does a task for a person, so their panels show the section only once Sail has
 * run on them (`sectionApplies`).
 */
export function SailSection({ task }: { task: TaskDetail }) {
  const all = useSailRuns({ taskId: task.id }).data ?? [];
  const reviewsShown = useReviewsShown();
  const runs = splitRuns(all, reviewsShown).others;
  // With a review behind the flag, the flag is on Reviews (sectionAttention), and no run here is the one to look at.
  const attention = reviewsShown && flaggedReview(all, task.attention) ? [] : task.attention;
  const overview = useSailOverview().data;
  const automations = overview?.automations ?? [];
  const epic = task.kind === "epic";
  const flagged = dismissableRun(runs, attention) !== null;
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
          attention={attention}
          title={(run) => automationTitle(automations, run.automation)}
          retryable={(run) => canRetryRun(run, all) && !pausedForRun(overview?.autoPaused, run)}
        />
      )}
      {(epic || task.manual) && runs.length === 0 ? <p className={cn(IN_LINE, "text-xs")}>No runs</p> : null}
    </TaskSection>
  );
}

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
  const label = runStatusLabel(run);
  // Done and Failed are what the icon says; any other state is said in words too.
  const plain = label === "Done" || label === "Failed";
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
      {open ? <RunDetails run={run} /> : null}
    </OneRow>
  );
}
