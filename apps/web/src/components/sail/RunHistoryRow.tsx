import { canRetryRun, type SailRun } from "@repo/contracts";
import { ChevronRightIcon, ExternalLinkIcon, RotateCwIcon } from "lucide-react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import type { ReactNode } from "react";
import { MachineLabel } from "~/components/sessions/MachineLabel";
import { isWebUrl } from "~/components/task/links.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useSessionActions } from "~/components/sessions/useSessionActions";
import { useRetrySailRun } from "~/state/mutations";
import { useBoard } from "~/state/queries";
import { formatCost, runStatusLabel, runStatusVariant, scheduledAnswerOf } from "./sail.logic";
import { runMachineOf, runSessionLink, shortSessionId, threadLinkLabel } from "./runHistory.logic";
import { RunReviewerLabel } from "./RunReviewerLabel";
import { useInCloud } from "~/state/queries";

/** The machine a run ran on, beside its automation: one whose own Sail made it, or one the board sent it to. */
export function RunMachineBadge({ run }: { run: Pick<SailRun, "machine" | "sentTo" | "checkoutPath"> }) {
  const on = runMachineOf(run);
  return on ? <MachineLabel name={on.name} folder={run.checkoutPath} title={`Ran on ${on.name}, ${on.how}`} /> : null;
}

/** Web URLs and T3 Code deep links; a runner's thread URL is shown as a link only if it is one of those. */
const isOpenable = (url: string) => isWebUrl(url) || url.startsWith("t3code://");

/**
 * One run in the history page: its status, automation, where it ran, when and what it said it did. What you can do
 * with it sits in its header, open or closed: Retry when its work can be tried again, and Ask an agent ▾ on a failure.
 * Clicking it opens what else the run kept: the error and output, a scheduled agent's handover, cost, model, and
 * what it can open (its thread, its session) as links among the details. In select mode (Clean up…) a checkbox
 * selects it for deleting.
 */
export function RunHistoryRow({
  run,
  others,
  automation,
  projectTitle,
  taskNumber,
  open,
  onOpenChange,
  paused = false,
  selecting,
  checked,
  disabled = false,
  onCheckedChange,
  action,
}: {
  run: SailRun;
  /** The loaded runs around it, newest first, so Retry isn't offered on a run a later one superseded. */
  others: readonly SailRun[];
  /** The automation's plain name. */
  automation: string;
  projectTitle: string | null;
  /** The run's task, when the board still has it. */
  taskNumber: number | string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Its automation paused itself in the run's project: a retry would only wait for Resume, so none is offered. */
  paused?: boolean;
  /** Clean up's select mode: a checkbox per run. */
  selecting: boolean;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** On a failed run, beside Retry: "Ask an agent ▾". */
  action?: ReactNode;
}) {
  const answer = scheduledAnswerOf(run);
  const at = run.finishedAt ?? run.startedAt ?? run.createdAt;
  const cost = formatCost(run.costUsd);
  const summary = answer?.summary || run.summary;
  // A deferred run's work comes round again by itself, on the new head: retrying it would redo nothing.
  const retryable = run.deferred === null && !paused && canRetryRun(run, others);
  const where = [projectTitle, taskNumber !== null ? `#${taskNumber}` : null].filter(Boolean).join(" ");
  return (
    <li className="text-xs">
      {/* Below sm the actions wrap onto their own line (basis-full), so a long error keeps the row's width. */}
      <div className="flex flex-wrap gap-x-2.5 gap-y-1.5 px-3 py-2.5 sm:flex-nowrap sm:px-4">
        {selecting ? (
          <input
            type="checkbox"
            aria-label={`Select the run ${run.id}`}
            className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-primary"
            checked={checked}
            disabled={disabled}
            onChange={(event) => onCheckedChange(event.currentTarget.checked)}
          />
        ) : null}
        <button
          type="button"
          aria-expanded={open}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpenChange(!open)}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              {/* At phone width a long status ("Deferred: API rate limit until 18:15") wraps inside the column instead of running under the age; sm and up keep the badge's fixed-height, single-line look. */}
              <Badge
                variant={runStatusVariant(run.status, run.deferred)}
                size="sm"
                className="max-w-full max-sm:h-auto max-sm:min-h-5 max-sm:whitespace-normal max-sm:py-px max-sm:text-left max-sm:leading-tight"
              >
                {runStatusLabel(run)}
              </Badge>
              <span className="min-w-0 truncate font-medium text-foreground">{automation}</span>
              <RunReviewerLabel run={run} />
              {where ? <span className="min-w-0 truncate text-muted-foreground">· {where}</span> : null}
              <RunMachineBadge run={run} />
            </span>
            {run.error ? (
              <span className="text-destructive-foreground [overflow-wrap:anywhere]">{run.error}</span>
            ) : summary ? (
              <span className="text-muted-foreground [overflow-wrap:anywhere]">{summary}</span>
            ) : null}
          </span>
          <span className="flex shrink-0 items-center gap-2 tabular-nums text-secondary-label">
            {cost ? <span className="hidden sm:inline">{cost}</span> : null}
            <span title={new Date(at).toLocaleString()}>{formatElapsedDurationLabel(at)}</span>
          </span>
        </button>
        {retryable || action ? (
          <span
            className={cn(
              // Lined up with the text: past the chevron (size-3.5 + gap-2) and, in select mode, the checkbox (size-3.5 + gap-2.5).
              "flex basis-full flex-wrap items-start justify-start gap-1.5 ps-[1.375rem] sm:shrink-0 sm:basis-auto sm:justify-end sm:self-start sm:ps-0",
              selecting && "ps-[2.875rem]",
            )}
          >
            {retryable ? <RetryButton runId={run.id} /> : null}
            {action}
          </span>
        ) : null}
      </div>
      {open ? <RunDetail run={run} summary={summary} cost={cost} /> : null}
    </li>
  );
}

function RunDetail({ run, summary, cost }: { run: SailRun; summary: string; cost: string | null }) {
  const answer = scheduledAnswerOf(run);
  const model = run.model ? [run.model.provider, run.model.model, run.model.effort].filter(Boolean).join(" · ") : null;
  const rows: Array<[string, ReactNode]> = [];
  if (run.error && summary) rows.push(["Summary", summary]);
  if (run.dryRun) rows.push(["Dry run", "Recorded what it would do; nothing was done."]);
  if (cost) rows.push(["Cost", cost]);
  if (model) rows.push(["Model", model]);
  if (run.runner) rows.push(["Runner", run.runner]);
  const on = runMachineOf(run);
  if (on) rows.push(["Machine", `${on.name}, ${on.how}`]);
  if (run.checkoutPath)
    rows.push([
      "Folder",
      <span key="checkoutPath" className="font-mono">
        {run.checkoutPath}
      </span>,
    ]);
  if (run.threadUrl && isOpenable(run.threadUrl)) {
    rows.push([
      "Thread",
      <DetailLink
        key="thread"
        href={run.threadUrl}
        external={isWebUrl(run.threadUrl)}
        label={threadLinkLabel(run.threadUrl)}
      />,
    ]);
  }
  if (run.exitCode !== null) rows.push(["Exit code", String(run.exitCode)]);
  if (run.sessionId) rows.push(["Session", <SessionValue key="sessionId" run={run} sessionId={run.sessionId} />]);
  if (run.worktreePath)
    rows.push([
      "Worktree",
      <span key="worktreePath" className="font-mono">
        {run.worktreePath}
      </span>,
    ]);
  rows.push(["Started", new Date(run.startedAt ?? run.createdAt).toLocaleString()]);
  if (run.finishedAt) rows.push(["Finished", new Date(run.finishedAt).toLocaleString()]);
  rows.push([
    "Run id",
    <span key="id" className="font-mono">
      {run.id}
    </span>,
  ]);
  return (
    <div className="flex flex-col gap-2.5 px-3 pb-3 ps-9 text-muted-foreground sm:px-4 sm:ps-10">
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="text-foreground/85 [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      {run.detail ? (
        <Block title={run.dryRun ? "What it would run" : run.status === "failed" ? "Error output" : "Output"}>
          {run.detail}
        </Block>
      ) : null}
      {answer ? <Block title="Handover">{answer.handover || "Nothing passed on."}</Block> : null}
    </div>
  );
}

const LINK_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-sm text-info-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring";

/** Something a run can open, as a link in its details (not a button: it opens, it doesn't act). */
export function DetailLink({ href, external, label }: { href: string; external: boolean; label: string }) {
  return (
    <a href={href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})} className={LINK_CLASS}>
      {label}
      <ExternalLinkIcon aria-hidden className="size-3" />
    </a>
  );
}

/**
 * The run's agent session: Open session (in a terminal, as from the task panel) when it is linked on the run's task,
 * then its short id; the whole id is in the tooltip.
 */
export function SessionValue({ run, sessionId }: { run: SailRun; sessionId: string }) {
  const link = runSessionLink(useBoard().data?.tasks, run);
  const inCloud = useInCloud();
  const short = (
    <span className="font-mono text-muted-foreground" title={`Session ${sessionId}`}>
      {shortSessionId(sessionId)}
    </span>
  );
  // A cloud board has no terminal to open it in.
  return link && run.taskId && !inCloud ? (
    <span className="inline-flex flex-wrap items-center gap-x-2">
      <OpenSessionLink taskId={run.taskId} link={link} />
      {short}
    </span>
  ) : (
    short
  );
}

function OpenSessionLink({ taskId, link }: { taskId: string; link: NonNullable<ReturnType<typeof runSessionLink>> }) {
  const session = useSessionActions(taskId);
  return (
    <button type="button" className={LINK_CLASS} disabled={session.pending} onClick={() => session.open(link)}>
      Open session
      <ExternalLinkIcon aria-hidden className="size-3" />
    </button>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-2xs font-medium uppercase tracking-wide">{title}</span>
      <pre className="max-h-56 overflow-auto rounded-md bg-muted/60 px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/85">
        {children}
      </pre>
    </div>
  );
}

/** Frees the run's work for the engine's next pass, which acts again if there is still work to do. */
function RetryButton({ runId }: { runId: string }) {
  const retry = useRetrySailRun();
  return (
    <EditingControls>
      <Button
        size="xs"
        variant="outline"
        className="shrink-0"
        disabled={retry.isPending}
        title="Let Sail try this again on its next pass"
        onClick={() => retry.mutate(runId)}
      >
        <RotateCwIcon />
        Retry
      </Button>
    </EditingControls>
  );
}
