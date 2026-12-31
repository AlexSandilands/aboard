import type { SailRun } from "@repo/contracts";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  ExternalLinkIcon,
  RotateCwIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { RunDetails } from "~/components/sail/RunDetails";
import { RunMachineBadge } from "~/components/sail/RunHistoryRow";
import { retryTitle, runReviewer, runStatusLabel } from "~/components/sail/sail.logic";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import { OneRow } from "~/components/shared/OneRow";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { formatElapsedDurationLabel, formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useReadOnly } from "~/state/connection";
import { useRetrySailRun } from "~/state/mutations";
import {
  handOffFailed,
  isActive,
  reviewerNote,
  reviewerState,
  runTime,
  shortSha,
  verdictText,
  type PrRound,
  type ReviewerAttempt,
  type RoundMark,
} from "./rounds.logic";

export const ROUND_ICON: Record<RoundMark, ReactNode> = {
  clean: <CircleCheckIcon />,
  issues: <TriangleAlertIcon />,
  failed: <CircleXIcon />,
  going: <Spinner size="sm" />,
  waiting: <CircleDashedIcon />,
  skipped: <CircleSlashIcon />,
};

/** A round of Sail's reviews: a row for each reviewer, then what became of them together when there were several. */
export function PrReviews({
  round,
  current,
  retryable,
}: {
  round: PrRound;
  /** What it found still stands. */
  current: boolean;
  retryable: (run: SailRun) => boolean;
}) {
  return (
    <ul>
      {round.reviewers.map((reviewer) => (
        <li key={reviewer.slotId}>
          <Reviewer
            reviewer={reviewer}
            sha={shortSha(round.headOid)}
            note={reviewerNote(reviewer, round)}
            current={current}
            retryable={retryable(reviewer.run)}
          />
        </li>
      ))}
      {round.handoffs.map((run) => (
        <li key={run.id}>
          <HandOff run={run} current={current} retryable={retryable(run)} />
        </li>
      ))}
    </ul>
  );
}

function Reviewer({
  reviewer,
  sha,
  note,
  current,
  retryable,
}: {
  reviewer: ReviewerAttempt;
  sha: string;
  /** What the round's heading doesn't say of this one. */
  note: string | null;
  current: boolean;
  retryable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { run, output, others } = reviewer;
  const state = reviewerState(reviewer, current);
  const who = runReviewer(run);
  const name = who?.kind === "reviewer" ? who.label : "Reviewer";
  let detail: ReactNode;
  if (output) {
    detail = (
      <>
        {[verdictText(reviewer), note].filter(Boolean).join(" · ")}
        {" · "}
        <a
          href={output.reviewUrl}
          target="_blank"
          rel="noreferrer"
          // Over the row's own press area.
          className="relative inline-flex items-center gap-1 rounded-sm text-foreground/85 underline decoration-foreground/30 underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          View on GitHub
          <ExternalLinkIcon aria-hidden className="size-3" />
        </a>
      </>
    );
  } else if (isActive(run)) {
    const going = run.startedAt
      ? `Reviewing ${sha}, started ${formatRelativeTimeLabel(run.startedAt)}`
      : `Queued for ${sha}`;
    detail = [going, note].filter(Boolean).join(" · ");
  } else {
    detail = [state.word === "Failed" ? null : state.word, run.error ?? run.summary, note].filter(Boolean).join(" · ");
  }
  return (
    <OneRow
      icon={ROUND_ICON[state.mark]}
      tone={state.tone}
      name={
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="sr-only">{state.word}: </span>
          {who?.kind === "reviewer" && who.provider ? (
            <ProviderIcon id={who.provider} className="size-3.5 shrink-0" />
          ) : null}
          <span className="min-w-0 wrap-anywhere">{name}</span>
          <RunMachineBadge run={run} />
        </span>
      }
      // The button is taller on a phone, and would touch this line.
      detail={retryable ? <span className="block max-sm:pt-1.5">{detail}</span> : detail}
      detailTone={!output && state.tone === "error" ? "error" : "muted"}
      expanded={open}
      target={{ onClick: () => setOpen(!open) }}
      end={retryable ? <RetryButton run={run} name={name} /> : null}
    >
      {open ? (
        <>
          <RunDetails run={run} />
          {others.length > 0 ? (
            <div className="pt-2 text-xs text-muted-foreground">
              <p className="font-medium">Other tries at this commit</p>
              <ul className="space-y-1 pt-1">
                {others.map((other) => (
                  <li key={other.id} className="wrap-anywhere">
                    {[runStatusLabel(other), other.error ?? other.summary, formatRelativeTimeLabel(runTime(other))]
                      .filter(Boolean)
                      .join(" · ")}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
    </OneRow>
  );
}

/** What was done with several reviewers' reviews once all of them had finished. */
function HandOff({ run, current, retryable }: { run: SailRun; current: boolean; retryable: boolean }) {
  const failed = current && handOffFailed(run);
  const [open, setOpen] = useState(false);
  const label = runStatusLabel(run);
  const who = runReviewer(run);
  // "1 of 2" when the others failed or stopped.
  const reviewers =
    who?.kind === "handoff"
      ? `${who.finished < who.reviewers ? `${who.finished} of ` : ""}${who.reviewers} ${who.reviewers === 1 ? "reviewer" : "reviewers"}`
      : null;
  return (
    <OneRow
      icon={isActive(run) ? <Spinner size="sm" /> : <UsersIcon />}
      tone={failed ? "error" : isActive(run) ? "info" : "muted"}
      name={
        <>
          Hand-off
          {reviewers ? <span className="text-muted-foreground"> · {reviewers}</span> : null}
        </>
      }
      detail={[label === "Done" ? null : label, run.error ?? run.summary].filter(Boolean).join(" · ")}
      detailTone={failed ? "error" : "muted"}
      expanded={open}
      target={{ onClick: () => setOpen(!open) }}
      end={
        retryable ? (
          <RetryButton run={run} name="the hand-off" />
        ) : (
          <span className="tabular-nums">{formatElapsedDurationLabel(runTime(run))}</span>
        )
      }
    >
      {open ? <RunDetails run={run} /> : null}
    </OneRow>
  );
}

function RetryButton({ run, name }: { run: SailRun; name: string }) {
  const retry = useRetrySailRun();
  const readOnly = useReadOnly();
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={`Retry ${name}`}
      busy={retry.isPending}
      disabled={readOnly}
      title={retryTitle(run)}
      onClick={() => retry.mutate(run.id)}
    >
      <RotateCwIcon />
      Retry
    </Button>
  );
}
