import type { SailRun } from "@repo/contracts";
import { Fragment, type ReactNode } from "react";
import { runTime } from "~/components/review/rounds.logic";
import { isWebUrl } from "~/components/task/links.logic";
import { DetailLink, SessionValue } from "./RunHistoryRow";
import { threadLinkLabel } from "./runHistory.logic";
import { formatCost, runStatusLabel } from "./sail.logic";

/** Web URLs and T3 Code deep links; a runner's thread URL is shown as a link only if it is one of those. */
const isOpenable = (url: string) => isWebUrl(url) || url.startsWith("t3code://");

/** What a run's row in the task panel leaves out: where it ran, its cost, session and output. */
export function RunDetails({ run }: { run: SailRun }) {
  const cost = formatCost(run.costUsd);
  const at = runTime(run);
  const facts: Array<[string, ReactNode]> = [["Status", runStatusLabel(run)]];
  if (run.error && run.summary) facts.push(["Doing", run.summary]);
  if (run.runner) facts.push(["Runner", run.runner]);
  if (cost) facts.push(["Cost", cost]);
  if (run.exitCode !== null) facts.push(["Exit code", run.exitCode]);
  if (run.sessionId) facts.push(["Session", <SessionValue key="session" sessionId={run.sessionId} />]);
  if (run.threadUrl && isOpenable(run.threadUrl))
    facts.push(["Thread", <DetailLink key="thread" href={run.threadUrl} label={threadLinkLabel(run.threadUrl)} />]);
  facts.push(["When", new Date(at).toLocaleString()]);
  return (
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
  );
}
