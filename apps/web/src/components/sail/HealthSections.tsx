// How an automation is doing, on its detail and in Needs you: its week, the tuning hints read from it, and the
// projects it paused itself in (docs/features/sail.md#health-and-hints).
import { type SailAutoPause, type SailHint } from "@repo/contracts";
import { AlertTriangleIcon, InfoIcon, PauseCircleIcon, XCircleIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { DetailSection } from "~/components/settings/agents/SplitCard";
import { SettingsNote, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { formatElapsedDurationLabel, formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useAutomationWeek, useDismissHint, useResumeAutoPause } from "~/state/sailRunHistory";
import { useUpdateTask } from "~/state/mutations";
import { copyFixPrompt } from "./askAgent";
import type { AutomationItem } from "./AutomationRows";
import { formatCost, runStatusLabel, runStatusVariant, withConfigValue } from "./sail.logic";
import { dayLabel, spendText, weekBars } from "./health.logic";
import { RunHistoryLink } from "./RunHistoryLink";
import { RunReviewerLabel } from "./RunReviewerLabel";

/** This week: runs, failures and spend, a bar a day, and the latest runs. */
export function WeekSection({ automation }: { automation: string }) {
  const week = useAutomationWeek(automation);
  const data = week.data;
  return (
    <DetailSection title="This week">
      {!data ? (
        <SettingsNote>
          {week.error ? week.error.message : <Spinner className="size-3.5" aria-label="Loading the week" />}
        </SettingsNote>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3 px-3 py-3 sm:px-4">
            <Kpi value={String(data.runs)} label={data.runs === 1 ? "run" : "runs"} />
            <Kpi value={String(data.failed)} label="failed" tone={data.failed > 0 ? "danger" : undefined} />
            <Kpi value={spendText(data.spendUsd)} label="spent" />
            {data.deferred > 0 ? <Kpi value={String(data.deferred)} label="deferred" /> : null}
            {data.wouldRun > 0 ? <Kpi value={String(data.wouldRun)} label="would have run" /> : null}
            {data.gaveUp.review + data.gaveUp.comments > 0 ? (
              <Kpi value={String(data.gaveUp.review + data.gaveUp.comments)} label="gave up" tone="warning" />
            ) : null}
            <div className="ms-auto flex h-10 items-end gap-1" role="img" aria-label="Runs per day">
              {weekBars(data.days).map((bar) => (
                <span
                  key={bar.date}
                  title={`${dayLabel(bar.date)}: ${bar.runs} run${bar.runs === 1 ? "" : "s"}${bar.failed ? `, ${bar.failed} failed` : ""}`}
                  className="relative flex w-2.5 flex-col justify-end overflow-hidden rounded-sm bg-muted"
                  style={{ height: "100%" }}
                >
                  <span
                    className="w-full bg-primary/60"
                    style={{ height: `${(bar.height - bar.failedHeight) * 100}%` }}
                  />
                  <span className="w-full bg-destructive/80" style={{ height: `${bar.failedHeight * 100}%` }} />
                </span>
              ))}
            </div>
          </div>
          {data.lastRuns.length === 0 ? (
            <SettingsNote>No runs yet.</SettingsNote>
          ) : (
            <ul className="flex flex-col divide-y divide-border/50 border-t border-border/50">
              {data.lastRuns.map((run) => {
                const cost = formatCost(run.costUsd);
                const at = run.finishedAt ?? run.createdAt;
                return (
                  <li key={run.id} className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs sm:px-4">
                    <Badge variant={runStatusVariant(run.status, run.deferred)} size="sm">
                      {runStatusLabel(run)}
                    </Badge>
                    <RunReviewerLabel run={run} className="text-foreground/80" />
                    <span className="min-w-0 flex-1 truncate text-muted-foreground" title={run.error ?? run.summary}>
                      {run.error ?? run.summary}
                    </span>
                    {cost ? <span className="shrink-0 tabular-nums text-muted-foreground">{cost}</span> : null}
                    <span className="shrink-0 tabular-nums text-secondary-label" title={new Date(at).toLocaleString()}>
                      {formatElapsedDurationLabel(at)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex justify-end border-t border-border/50 px-3 py-2 sm:px-4">
            <RunHistoryLink automation={automation} label="All runs" size="xs" />
          </div>
        </>
      )}
    </DetailSection>
  );
}

function Kpi({ value, label, tone }: { value: string; label: string; tone?: "danger" | "warning" }) {
  return (
    <div className="flex flex-col">
      <span
        className={cn(
          "text-lg font-medium tabular-nums text-foreground",
          tone === "danger" && "text-destructive-foreground",
          tone === "warning" && "text-warning-foreground",
        )}
      >
        {value}
      </span>
      <span className="text-2xs text-muted-foreground">{label}</span>
    </div>
  );
}

/** What a hint's board-config action needs: how to save the automation's board config. */
export type HintTarget = Pick<AutomationItem, "saveConfig">;

/** Carries out a hint's one click. */
export function useApplyHint() {
  const updateTask = useUpdateTask();
  const dismiss = useDismissHint();
  // By id: Needs you has one of these for all its hints.
  const [applying, setApplying] = useState<ReadonlySet<string>>(new Set());
  /** Whether it was saved, with the hint's button busy until then. When it wasn't, the mutation says why. */
  const saved = async (hint: SailHint, save: () => Promise<unknown>): Promise<boolean> => {
    setApplying((ids) => new Set(ids).add(hint.id));
    try {
      await save();
    } catch {
      return false;
    } finally {
      setApplying((ids) => new Set([...ids].filter((id) => id !== hint.id)));
    }
    if (hint.done) toastManager.add({ type: "success", title: hint.done });
    return true;
  };
  const apply = async (hint: SailHint, target: HintTarget | undefined) => {
    const { action } = hint;
    switch (action.kind) {
      case "board_config": {
        if (!target) return;
        const save = () => target.saveConfig((current) => withConfigValue(current, action.key, action.value));
        // Applied: the hint has done its job, and comes back only if its situation does.
        if (await saved(hint, save)) dismiss.mutate(hint.id);
        return;
      }
      case "flag_tasks":
        await saved(hint, () => Promise.all(action.taskIds.map((id) => updateTask.mutateAsync({ id, sail: true }))));
        return;
      case "ask_agent":
        await copyFixPrompt(action.prompt, hint.done);
        // Handed over: until the next failure.
        dismiss.mutate(hint.id);
        return;
    }
  };
  return { apply, applying, dismiss };
}

export const HINT_ICONS: Record<SailHint["tone"], ReactNode> = {
  info: <InfoIcon className="text-info" />,
  warning: <AlertTriangleIcon className="text-warning" />,
  danger: <XCircleIcon className="text-destructive" />,
};

/** A hint with its one click and Dismiss, on an automation's detail. */
export function HintNotice({ hint, target }: { hint: SailHint; target?: HintTarget }) {
  const { apply, applying, dismiss } = useApplyHint();
  return (
    <div
      className={cn(
        "flex flex-wrap items-start gap-x-2.5 gap-y-2 rounded-lg border px-3 py-2.5 text-sm [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0",
        hint.tone === "danger"
          ? "border-destructive/30 bg-destructive/6"
          : hint.tone === "warning"
            ? "border-warning/30 bg-warning/6"
            : "border-info/30 bg-info/6",
      )}
    >
      {HINT_ICONS[hint.tone]}
      <span className="min-w-0 flex-1 basis-48 text-foreground">{hint.text}</span>
      <span className="flex shrink-0 items-center gap-1">
        <EditingControls needsManage>
          <Button size="xs" variant="outline" busy={applying.has(hint.id)} onClick={() => void apply(hint, target)}>
            {hint.action.label}
          </Button>
          <Button size="xs" variant="ghost-muted" onClick={() => dismiss.mutate(hint.id)}>
            Dismiss
          </Button>
        </EditingControls>
      </span>
    </div>
  );
}

/** The projects an automation paused itself in after failing there, each with why and Resume. */
export function PausedRows({ pauses }: { pauses: readonly SailAutoPause[] }) {
  const resume = useResumeAutoPause();
  return pauses.map((pause) => (
    <SettingsRow
      key={pause.projectId}
      title={
        <span className="flex items-center gap-2">
          <PauseCircleIcon aria-hidden className="size-4 shrink-0 text-warning" />
          Paused in {pause.projectTitle}
        </span>
      }
      description={`${pause.reason} · ${formatRelativeTimeLabel(pause.pausedAt)}`}
      control={
        <EditingControls>
          <Button
            size="xs"
            variant="outline"
            busy={resume.isPending && resume.variables.projectId === pause.projectId}
            disabled={resume.isPending}
            onClick={() => resume.mutate({ automation: pause.automation, projectId: pause.projectId })}
          >
            Resume
          </Button>
        </EditingControls>
      }
    />
  ));
}
