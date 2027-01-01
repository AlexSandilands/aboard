// Settings › Automations: what Sail is doing, what needs you, and every automation in a split card. The run history opens
// over it, in a window (`RunsWindow`).
import {
  automationTitleOf,
  canRetryRun,
  customAutomationId,
  limitsSummary,
  todaySummary,
  type SailOverview,
} from "@repo/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  FilePenLineIcon,
  GitPullRequestIcon,
  HistoryIcon,
  PauseCircleIcon,
  PauseIcon,
  PlayIcon,
  XCircleIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { CardGroup } from "~/components/shared/CardGroup";
import { SettingsNote, SettingsRow, SettingsSubsection, StatusDot } from "~/components/settings/shell/settingsLayout";
import { FROM_SETTINGS_LIST } from "~/components/settings/shell/settingsNavigation";
import { ManageNotice } from "~/components/settings/shell/ManageNotice";
import { Button } from "~/components/ui/button";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useResumeAutoPause } from "~/state/sailRunHistory";
import { useCustomAutomations, useDismissAutomationRequest } from "~/state/customAutomations";
import { useSailMachines } from "~/state/sailFleet";
import { useDismissSailRun, useRetrySailRun, useSetSailPaused } from "~/state/mutations";
import { useBoardProjects, useCantManage, useSailOverview, useSailProjectScopes } from "~/state/queries";
import { useRunsWindow } from "~/state/runsWindow";
import { useBoardAutomations } from "./AutomationRows";
import { automationReach, isOffEverywhere } from "./automationList.logic";
import { AskToFix } from "./AskAgentButtons";
import { NeedsYouCard } from "./NeedsYouCard";
import { TurnOnFirst } from "./TurnOn";
import { needsYouCounts } from "./sail.logic";
import { AutomationsSplit, customOf, type ListedAutomation } from "./AutomationsSplit";
import { HINT_ICONS, useApplyHint, type HintTarget } from "./HealthSections";
import { pausedForRun } from "./health.logic";
import { pauseDeliveryText } from "./fleet.logic";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

/** The page's content: the status strip, Needs you, and the list. */
export function SailAutomations() {
  const navigate = useNavigate();
  const overview = useSailOverview();
  const { message, items, rejected = 0 } = useBoardAutomations();
  const cantManage = useCantManage();
  const customs = useCustomAutomations().data;
  const projects = useBoardProjects()?.filter((p) => p.archivedAt === null) ?? [];
  const scopes = useSailProjectScopes(projects.map((p) => p.id));
  const listed: ListedAutomation[] = items.map((item) => ({
    ...item,
    reach: automationReach(
      item.automation.key,
      item.entry,
      projects.map((p, i) => ({ title: p.title, entries: scopes[i]?.data })),
      overview.data?.elsewhere,
    ),
    lastRun: overview.data?.lastRuns.find((r) => r.automation === item.automation.key),
    previewRuns: overview.data?.previewRuns.find((r) => r.automation === item.automation.key)?.count ?? 0,
    custom: customOf(customs, item.automation.key),
  }));
  // Not known until every project's scope has loaded: before that a project's own switch would be missed.
  const nothingOn = scopes.every((s) => s.data) && !listed.some((i) => !isOffEverywhere(i.reach));
  return (
    <SettingsSubsection id="sail.automations">
      {overview.data && !message ? (
        <>
          <StatusStrip overview={overview.data} anyOn={listed.some((i) => !isOffEverywhere(i.reach))} />
          <ManageNotice>
            Automations can only be read here. Pausing and resuming Sail, and retrying a run, still work.
          </ManageNotice>
          {nothingOn && !cantManage ? (
            // The empty state: nothing is on, so the first thing to offer is switching a sensible set on.
            <TurnOnFirst items={listed} />
          ) : null}
          <NeedsYou
            overview={overview.data}
            onSelect={(key) => selectAutomation(key)}
            targetFor={(key) => {
              const item = listed.find((i) => i.automation.key === key);
              return item ? { saveConfig: item.saveConfig } : undefined;
            }}
          />
          <section className="space-y-2.5">
            <AutomationsSplit items={listed} rejected={rejected} />
          </section>
        </>
      ) : (
        <CardGroup>
          <SettingsNote>{message ?? (overview.error ? overview.error.message : "Loading Sail...")}</SettingsNote>
        </CardGroup>
      )}
    </SettingsSubsection>
  );

  function selectAutomation(key: string) {
    const custom = customOf(customs, key);
    if (custom) {
      void navigate({
        to: "/settings/automations/custom/$customId",
        params: { customId: custom.id },
        state: FROM_SETTINGS_LIST,
      });
    } else void navigate({ to: "/settings/$page", params: { page: "automations" }, search: { automation: key } });
  }
}

/**
 * What Sail is doing at a glance: running, paused or with nothing on; today's runs and spend; how many run at
 * once; Pause Sail and the run history.
 */
function StatusStrip({ overview, anyOn }: { overview: SailOverview; anyOn: boolean }) {
  const setPaused = useSetSailPaused();
  const { paused } = overview;
  // A machine running its own Sail that Pause Sail (or Resume) hasn't reached yet.
  const delivery = pauseDeliveryText(useSailMachines().data ?? [], paused);
  const state = paused ? "Paused: no new runs start" : anyOn ? "Running" : "Nothing is on";
  return (
    <CardGroup className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:px-4 light:[&>*+*]:border-t-0">
      <StatusDot tone={paused ? "warning" : anyOn ? "success" : "muted"} label={state} />
      <span className="text-sm font-medium text-foreground">{state}</span>
      <span className="min-w-0 text-xs text-muted-foreground">
        {anyOn || paused
          ? `${todaySummary(overview.today)} · ${limitsSummary(overview.engine)}`
          : "Sail does nothing until you switch an automation on."}
      </span>
      <span className="ms-auto flex items-center gap-1">
        <EditingControls>
          <Button
            id={"sail.automations.pause-sail" satisfies SettingId}
            size="xs"
            variant={paused ? "outline" : "ghost-muted"}
            className={cn("scroll-mt-4", paused && "border-warning/50 bg-warning/8 text-warning-foreground")}
            onClick={() => setPaused.mutate(!paused)}
          >
            {paused ? <PlayIcon /> : <PauseIcon />}
            {paused ? "Resume" : "Pause Sail"}
          </Button>
        </EditingControls>
        <Button
          id={"sail.runs" satisfies SettingId}
          size="xs"
          variant="outline"
          onClick={() => useRunsWindow.getState().show()}
        >
          <HistoryIcon />
          Runs
        </Button>
      </span>
      {delivery ? <span className="basis-full text-xs text-warning-foreground">{delivery}</span> : null}
    </CardGroup>
  );
}

/**
 * What only the user can sort out: failed runs, automations that paused themselves in a project, automations agents proposed,
 * automations missing setup, and tuning hints. Hidden when empty.
 */
function NeedsYou({
  overview,
  onSelect,
  targetFor,
}: {
  overview: SailOverview;
  onSelect: (automation: string) => void;
  targetFor: (automation: string) => HintTarget | undefined;
}) {
  const retry = useRetrySailRun();
  const dismissRun = useDismissSailRun();
  const dismissRequest = useDismissAutomationRequest();
  const resume = useResumeAutoPause();
  const hint = useApplyHint();
  const navigate = useNavigate();
  const { needsYou: needs, autoPaused, hints } = overview;
  const titleOf = (key: string) => automationTitleOf(overview.automations, key);
  if (needs.length + autoPaused.length + hints.length === 0) return null;
  return (
    <NeedsYouCard counts={needsYouCounts(overview)}>
      {autoPaused.map((pause) => (
        <SettingsRow
          key={`paused:${pause.automation}:${pause.projectId}`}
          title={
            <NeedTitle icon={<PauseCircleIcon className="text-warning" />}>
              {titleOf(pause.automation)} paused itself in {pause.projectTitle}
            </NeedTitle>
          }
          description={`${pause.reason} · ${formatRelativeTimeLabel(pause.pausedAt)}`}
          control={
            <>
              <EditingControls>
                <Button
                  size="xs"
                  variant="outline"
                  busy={
                    resume.isPending &&
                    resume.variables.automation === pause.automation &&
                    resume.variables.projectId === pause.projectId
                  }
                  disabled={resume.isPending}
                  onClick={() => resume.mutate({ automation: pause.automation, projectId: pause.projectId })}
                >
                  Resume
                </Button>
              </EditingControls>
              <Button size="xs" variant="ghost-muted" onClick={() => onSelect(pause.automation)}>
                Open
              </Button>
            </>
          }
        />
      ))}
      {needs.map((need) => {
        switch (need.kind) {
          case "failed_run":
            return (
              <SettingsRow
                key={`run:${need.run.id}`}
                title={
                  <NeedTitle icon={<XCircleIcon className="text-destructive" />}>
                    {need.title} failed on {need.task}
                  </NeedTitle>
                }
                description={`${need.run.error ?? need.run.summary} · ${formatRelativeTimeLabel(need.run.updatedAt)}`}
                control={
                  <>
                    {canRetryRun(need.run) && !pausedForRun(autoPaused, need.run) ? (
                      <EditingControls>
                        <Button
                          size="xs"
                          variant="outline"
                          busy={retry.isPending && retry.variables === need.run.id}
                          disabled={retry.isPending}
                          onClick={() => retry.mutate(need.run.id)}
                        >
                          Retry
                        </Button>
                      </EditingControls>
                    ) : null}
                    <AskToFix run={need.run} automationTitle={need.title} task={need.task} />
                    <EditingControls>
                      <Button size="xs" variant="ghost-muted" onClick={() => dismissRun.mutate(need.run.id)}>
                        Dismiss
                      </Button>
                    </EditingControls>
                  </>
                }
              />
            );
          case "automation_request": {
            const customId = customAutomationId(need.automation) ?? "";
            return (
              <SettingsRow
                key={`request:${need.automation}`}
                title={
                  <NeedTitle icon={<FilePenLineIcon className="text-info" />}>
                    {need.change ? `Change to ${need.name}` : `New automation · ${need.name}`}
                  </NeedTitle>
                }
                description={`From ${need.createdBy} · ${formatRelativeTimeLabel(need.createdAt)}. ${
                  need.change ? "It goes on as it is until you say yes." : "It is off until you say yes."
                }`}
                control={
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void navigate({
                          to: "/settings/automations/custom/$customId/review",
                          params: { customId },
                          state: FROM_SETTINGS_LIST,
                        })
                      }
                    >
                      Review
                    </Button>
                    <EditingControls needsManage>
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        busy={dismissRequest.isPending && dismissRequest.variables === customId}
                        disabled={dismissRequest.isPending}
                        onClick={() => dismissRequest.mutate(customId)}
                      >
                        {need.change ? "Dismiss" : "Delete"}
                      </Button>
                    </EditingControls>
                  </>
                }
              />
            );
          }
          case "pr_approval":
            return (
              <SettingsRow
                key={`pr:${need.url}`}
                title={
                  <NeedTitle icon={<GitPullRequestIcon className="text-info" />}>
                    Ready for your approval · {need.pr} {need.title}
                  </NeedTitle>
                }
                description={`${need.author ? `By ${need.author} · ` : ""}${need.reason} · ${formatRelativeTimeLabel(need.since)}`}
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    render={
                      <a href={need.url} target="_blank" rel="noreferrer" aria-label={`Open ${need.pr} on GitHub`} />
                    }
                  >
                    Open PR
                  </Button>
                }
              />
            );
          case "setup":
            return (
              <SettingsRow
                key={`setup:${need.automation}`}
                title={
                  <NeedTitle icon={<AlertTriangleIcon className="text-warning" />}>
                    {need.title} can&apos;t run as set up
                  </NeedTitle>
                }
                description={need.reason}
                control={
                  <Button size="xs" variant="outline" onClick={() => onSelect(need.automation)}>
                    Fix
                  </Button>
                }
              />
            );
        }
      })}
      {hints.map((h) => (
        <SettingsRow
          key={`hint:${h.id}`}
          title={
            <NeedTitle icon={HINT_ICONS[h.tone]}>
              {h.automation ? `${titleOf(h.automation)}: ` : ""}
              {h.text}
            </NeedTitle>
          }
          control={
            <>
              <EditingControls needsManage>
                <Button
                  size="xs"
                  variant="outline"
                  busy={hint.applying.has(h.id)}
                  onClick={() => void hint.apply(h, h.automation ? targetFor(h.automation) : undefined)}
                >
                  {h.action.label}
                </Button>
              </EditingControls>
              <EditingControls needsManage>
                <Button size="xs" variant="ghost-muted" onClick={() => hint.dismiss.mutate(h.id)}>
                  Dismiss
                </Button>
              </EditingControls>
            </>
          }
        />
      ))}
    </NeedsYouCard>
  );
}

function NeedTitle({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
      {icon}
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}
