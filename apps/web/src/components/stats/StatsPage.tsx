import {
  automationTitleOf,
  AGENT_HARNESSES,
  limitProviders,
  type AppSettings,
  formatProjectScope,
  parseProjectScope,
  STATS_PERIODS,
  type StatsPeriod,
  type StatsResponse,
  type StatsSeries,
} from "@repo/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { APP_WINDOW_HEADER_CLASS, AppRouteModal, AppRouteModalClose } from "~/components/layout/AppRouteModal";
import { useLeaveWindow } from "~/components/settings/shell/settingsNavigation";
import { useScrollSpyJump } from "~/hooks/useScrollSpy";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { ProjectScopeCombobox } from "~/components/project/ProjectScopeCombobox";
import { Spinner } from "~/components/ui/spinner";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { ApiError } from "~/lib/api";
import { useBoard, useBoardProjects, useSailOverview, useSettingsSelect, useStats } from "~/state/queries";
import { cn } from "~/lib/utils";
import { priceSourceText } from "~/components/task/usage.logic";
import type { StatsMachineRow } from "@repo/contracts";
import { BucketKindContext, SERIES_COLORS, type ChartSeries } from "./chartParts";
import { KpiTile } from "./KpiTile";
import {
  breakdownRows,
  changeVsPrevious,
  formatStatsValue,
  isQuiet,
  parseStatsPeriod,
  periodLabel,
  previousPeriodLabel,
  runsByAutomation,
  runsByStatusWeekly,
  runsInStatuses,
  valuesOrZero,
} from "./stats.logic";
import { CostBarCell } from "./CostBarCell";
import { ModelsTable } from "./ModelsTable";
import { PlanLimitsSection } from "./PlanLimitsSection";
import { SortedBars } from "./SortedBars";
import {
  hasStatsCharts,
  statsSection,
  statsSectionOf,
  type StatsCardId,
  visibleStatsCards,
  type StatsSectionId,
} from "./statsNav.logic";
import { StatsRail } from "./StatsRail";
import { TrendLine } from "./TrendLine";
import { ChartPrefsContext, useChartPrefs } from "./useChartPrefs";
import { WeeklyBars } from "./WeeklyBars";

/** Frames (about 60 a second) to wait for a URL hash's target to render. */
const HASH_TRIES = 120;

const NO_PROVIDERS: ReadonlyArray<never> = [];
// Outside the component so the settings query's selector is stable; structural sharing keeps the list's identity.
const selectLimitProviders = (settings: AppSettings) => limitProviders(settings);

const EMPTY: StatsSeries = {
  unit: "count",
  values: [],
  total: null,
  previousTotal: null,
};

/** Route component for `/stats`: the Stats window over the board, with trends by week (by day for one week) over the board's history (docs/features/stats.md). */
export function StatsPage() {
  const leave = useLeaveWindow();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_app/stats" });
  const weeks = parseStatsPeriod(search.weeks);
  // As written in the URL: an id of a project that is gone stays, so the API answers 404 and the page says so.
  const projectIds = useMemo(() => parseProjectScope(search.project), [search.project]);
  const stats = useStats(weeks, projectIds);
  const limitHarnesses = useSettingsSelect(selectLimitProviders) ?? NO_PROVIDERS;
  const projects = useBoardProjects() ?? [];
  const chosen = projects.filter((project) => projectIds.includes(project.id));
  // A project that was deleted or archived since the link was made: the API says 404, so say so and offer the whole board.
  const unknownProject = stats.error instanceof ApiError && stats.error.status === 404 && projectIds.length > 0;

  const setSearch = (patch: { project?: string | undefined; weeks?: StatsPeriod }) =>
    void navigate({
      to: "/stats",
      search: {
        weeks: patch.weeks ?? weeks,
        project: "project" in patch ? patch.project : (search.project ?? undefined),
      },
      replace: true,
    });

  const allIds = projects.map((project) => project.id);
  // The hash makes the link land here again; replacing it keeps Back from stepping through every pick.
  const setHash = (id: string) =>
    void navigate({
      to: "/stats",
      search: { weeks, project: search.project ?? undefined },
      hash: id,
      hashScrollIntoView: false,
      replace: true,
    });

  const scopeLabel =
    chosen.length === 0 ? "All projects" : chosen.length === 1 ? chosen[0]!.title : `${chosen.length} projects`;

  return (
    <AppRouteModal label="Stats" onClosed={leave}>
      <StatsBody
        data={stats.data}
        planLimits={limitHarnesses.length > 0}
        onJumped={setHash}
        header={
          // On a phone the controls take a row of their own under the title and the close button.
          <header className={cn(APP_WINDOW_HEADER_CLASS, "max-sm:h-auto max-sm:flex-wrap max-sm:py-2")}>
            <div className="flex min-w-0 items-center gap-2 max-sm:flex-1">
              <h1 className="shrink-0 text-sm font-medium">Stats</h1>
              {/* Beside the title, where it comes and goes without moving the controls or the charts. */}
              <p role="status" className="truncate text-xs text-muted-foreground">
                {stats.data?.readingMachines ? "Asking your machines for the latest…" : null}
              </p>
              {stats.isFetching && stats.data && !stats.data.readingMachines ? (
                <Spinner size="sm" tone="muted" aria-label="Refreshing" />
              ) : null}
            </div>
            <div className="ms-auto flex min-w-0 shrink-0 items-center gap-2 max-sm:order-3 max-sm:ms-0 max-sm:w-full">
              <ProjectScopeCombobox
                projects={projects}
                selectedIds={projectIds}
                onChange={(ids) => setSearch({ project: formatProjectScope(ids, allIds) })}
                projectSettings={false}
                trigger={
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-w-0 justify-between max-sm:flex-1 sm:w-44"
                    aria-label="Projects"
                  />
                }
              >
                <span className="flex min-w-0 items-center gap-2">
                  {chosen.length === 1 ? (
                    <ProjectFavicon title={chosen[0]!.title} icon={chosen[0]!.icon} className="size-4 shrink-0" />
                  ) : null}
                  <span className="truncate">{scopeLabel}</span>
                </span>
                <ChevronDownIcon />
              </ProjectScopeCombobox>
              <ToggleGroup
                aria-label="Period"
                value={[String(weeks)]}
                onValueChange={(next) => {
                  const period = parseStatsPeriod(next[0]);
                  if (next[0] !== undefined) setSearch({ weeks: period });
                }}
              >
                {STATS_PERIODS.map((period) => (
                  <Toggle
                    key={period}
                    value={String(period)}
                    aria-label={`${period} ${period === 1 ? "week" : "weeks"}`}
                  >
                    {period}w
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>
            <AppRouteModalClose />
          </header>
        }
      >
        {limitHarnesses.length > 0 ? <PlanLimitsSection providers={limitHarnesses} /> : null}
        {unknownProject ? (
          <p className="text-sm text-muted-foreground">
            A project in this selection isn't on the board any more.{" "}
            <button
              type="button"
              className="rounded-sm underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setSearch({ project: undefined })}
            >
              Show all projects
            </button>
          </p>
        ) : stats.data ? (
          <div
            aria-busy={stats.isPlaceholderData}
            // The sections' own gaps are small; this is the room between one section and the chart above it.
            className={cn(
              "space-y-10",
              stats.isPlaceholderData && "opacity-60 transition-opacity motion-reduce:transition-none",
            )}
          >
            <BucketKindContext value={stats.data.bucket}>
              <StatsSections data={stats.data} />
            </BucketKindContext>
          </div>
        ) : stats.isError ? (
          <p className="text-sm text-destructive light:text-destructive-foreground">Couldn't load the stats.</p>
        ) : (
          <Spinner />
        )}
      </StatsBody>
    </AppRouteModal>
  );
}

/**
 * The window's body: the rail down the window's left, as in Settings, and beside it the header above the page's
 * scroll area. It runs scroll-spy over the page's sections and
 * cards for the rail's highlight, scrolls to a pick, and on first load to the URL hash. (It is its own component so
 * the scroll area exists when its effects run: the window renders its content after the route component.)
 */
function StatsBody({
  data,
  planLimits,
  onJumped,
  header,
  children,
}: {
  data: StatsResponse | undefined;
  /** Whether the page shows Plan limits, for the rail to list it. */
  planLimits: boolean;
  header: ReactNode;
  /** After a pick has scrolled the page, with the section or card's id. */
  onJumped: (id: string) => void;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const scrollTo = useScrollSpyJump(scrollRef, "data-stats-nav", setActive);

  /** Scrolls the page to a section or card and lights it in the rail. False when it isn't on the page. */
  const scrollToTarget = (id: string, smooth: boolean): boolean => {
    const area = scrollRef.current;
    const element = document.getElementById(id);
    if (!area || !element || !area.contains(element)) return false;
    scrollTo(element, id, { smooth });
    return true;
  };

  const jump = (id: string) => {
    if (scrollToTarget(id, !window.matchMedia("(prefers-reduced-motion: reduce)").matches)) onJumped(id);
  };

  // A link or reload with a hash lands on its section or card once the charts have rendered (they render with the
  // data, so a few frames is plenty; the wait covers a slow first paint). A hash that names nothing on the page is
  // left alone, and a card that isn't drawn this time falls back to its section.
  const charted = hasStatsCharts(data);
  const hashDone = useRef(false);
  useEffect(() => {
    if (hashDone.current || !charted) return;
    const id = hashId();
    const section = statsSectionOf(id);
    if (!section) {
      hashDone.current = true;
      return;
    }
    // A card this response doesn't draw (Runs by automation when none ran) goes straight to its section.
    const target = visibleStatsCards(section, data).some((card) => card.id === id) ? id : section.id;
    let tries = 0;
    let frame = 0;
    const attempt = () => {
      if (scrollToTarget(target, false) || ++tries >= HASH_TRIES) {
        hashDone.current = true;
        return;
      }
      frame = requestAnimationFrame(attempt);
    };
    attempt();
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs once the charts first render; scrollToTarget only reads refs
  }, [charted]);

  return (
    <div className="relative flex min-h-0 flex-1">
      <StatsRail data={data} planLimits={planLimits} active={active} onJump={jump} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {header}
        <div ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-4xl space-y-6 px-4 pt-4 pb-24 sm:px-6">{children}</div>
        </div>
      </div>
    </div>
  );
}

function seriesOf(data: StatsResponse, name: string): StatsSeries {
  return data.series[name] ?? { ...EMPTY, values: data.buckets.map(() => null) };
}

/** A series as a chart wants it. Counts and costs read null as a quiet bucket, so bars get zeros. */
function chartSeries(
  data: StatsResponse,
  name: string,
  label: string,
  color: string,
  { zeros = false }: { zeros?: boolean } = {},
): ChartSeries {
  const { values } = seriesOf(data, name);
  return {
    key: name,
    label,
    color,
    values: zeros ? valuesOrZero(values) : values,
  };
}

/** The sum of several series' totals, for a headline over a family such as findings by severity. */
function sumTotals(data: StatsResponse, names: ReadonlyArray<string>): Pick<StatsSeries, "total" | "previousTotal"> {
  const all = names.map((name) => seriesOf(data, name));
  return {
    total: all.reduce((sum, s) => sum + (s.total ?? 0), 0),
    previousTotal: all.reduce((sum, s) => sum + (s.previousTotal ?? 0), 0),
  };
}

/** What ran an agent session, as the `sessions_by_harness` breakdown keys it: a harness id, or a T3 Code thread. */
const sessionSource = (key: string): string =>
  key === "t3_thread"
    ? "T3 Code threads"
    : key in AGENT_HARNESSES
      ? AGENT_HARNESSES[key as keyof typeof AGENT_HARNESSES].label
      : key;

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const STALL_NAMES = ["friction.stalls.stale", "friction.stalls.waiting"];

const FINDING_SEVERITIES = [
  ["blocking", "Blocking", SERIES_COLORS.error],
  ["major", "Major", SERIES_COLORS.warning],
  ["minor", "Minor", SERIES_COLORS.info],
  ["nit", "Nit", SERIES_COLORS.muted],
] as const;

// The statuses a task waits in before Done, in column order, with the series each is read from.
const OPEN_STATUSES = [
  ["backlog", "Backlog", SERIES_COLORS.muted],
  ["planned", "Planned", SERIES_COLORS.info],
  ["in_progress", "In progress", SERIES_COLORS.primary],
  ["review", "Review", SERIES_COLORS.warning],
] as const;

// What ran the sessions a cost came from, as the cost_usd.harness.* series key them.
const COST_HARNESSES = [
  ["claude-code", "Claude Code", SERIES_COLORS.primary],
  ["codex", "Codex", SERIES_COLORS.muted],
  ["t3_thread", "T3 Code threads", SERIES_COLORS.success],
  ["copilot-cli", "Copilot CLI", SERIES_COLORS.warning],
] as const;

const TOKEN_KINDS = [
  ["input", "Input", SERIES_COLORS.primary],
  ["output", "Output", SERIES_COLORS.success],
  ["cache_read", "Cache read", SERIES_COLORS.muted],
  ["cache_write", "Cache write", SERIES_COLORS.warning],
] as const;

const usd = (value: number) => formatStatsValue(value, "usd");

const GAVE_UP = [
  ["review_prs", "Review PRs", SERIES_COLORS.warning],
  ["fix_prs", "Fix PRs", SERIES_COLORS.error],
] as const;

// Every status a run can end in the series, so the columns and bar segments add up to the Runs total; a run still
// queued or running is bucketed by its last update.
const RUN_STATUSES = [
  ["succeeded", "Succeeded", SERIES_COLORS.success, ["succeeded"]],
  ["failed", "Failed", SERIES_COLORS.error, ["failed"]],
  ["skipped", "Skipped", SERIES_COLORS.muted, ["skipped"]],
  ["in_progress", "In progress", SERIES_COLORS.info, ["queued", "running"]],
] as const;

/** The section or card id in the URL hash, if any. */
const hashId = (): string => decodeURIComponent(window.location.hash.slice(1));

/**
 * False until the component has been painted once. The page draws its first section alone, so its charts show without
 * waiting for the others, which are below the fold. Opened on a link to a section or card it is true at once: the jump
 * there needs the page's full height, or a card low in the first section stops short of the top.
 */
function useAfterFirstPaint(): boolean {
  const [painted, setPainted] = useState(() => statsSectionOf(hashId()) !== null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A frame's callback runs before its paint, and a timer set there after it.
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => startTransition(() => setPainted(true)));
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, []);
  return painted;
}

function StatsSections({ data }: { data: StatsResponse }) {
  const rest = useAfterFirstPaint();
  const catalogue = useSailOverview().data?.automations ?? [];
  const boardTasks = useBoard().data?.tasks ?? [];
  const per = data.bucket === "day" ? "day" : "week";
  const previousLabel = previousPeriodLabel(data);
  const count = (value: number | null) => formatStatsValue(value, "count");
  const kpi = (
    label: string,
    name: string,
    better?: "up" | "down",
    override?: Pick<StatsSeries, "total" | "previousTotal">,
  ) => {
    const series = seriesOf(data, name);
    const { total, previousTotal } = override ?? series;
    return (
      <KpiTile
        label={label}
        value={formatStatsValue(total, series.unit)}
        change={changeVsPrevious(total, previousTotal)}
        better={better}
        previousLabel={previousLabel}
      />
    );
  };

  if (isQuiet(data.series)) {
    return (
      <p className="text-sm text-muted-foreground">
        Nothing happened {data.projects.length ? `in ${data.projects.map((p) => p.title).join(", ")} ` : ""}in{" "}
        {periodLabel(data)}, or the {per}s before. Charts appear as tasks are finished and agents run.
      </p>
    );
  }

  // Tokens & cost: sums and ratios of the period's series.
  const total = (name: string) => seriesOf(data, name);
  const tokenTotals = sumTotals(
    data,
    TOKEN_KINDS.map(([key]) => `tokens.${key}`),
  );
  const ratio = (a: number | null, b: number | null) => (a !== null && b ? a / b : null);
  const perTask = {
    total: ratio(total("cost_usd.estimated").total, total("tasks_completed").total),
    previousTotal: ratio(total("cost_usd.estimated").previousTotal, total("tasks_completed").previousTotal),
  };
  const inputOf = (which: "total" | "previousTotal") =>
    (["input", "cache_read", "cache_write"] as const).reduce((n, k) => n + (total(`tokens.${k}`)[which] ?? 0), 0);
  const cacheShare = {
    total: ratio(total("tokens.cache_read").total, inputOf("total")),
    previousTotal: ratio(total("tokens.cache_read").previousTotal, inputOf("previousTotal")),
  };
  const purposeLabel = (key: string) =>
    (
      {
        review: "Board review",
        import: "Issue import",
        ask: "Settings questions",
        checklist: "Project checklists",
      } as Record<string, string>
    )[key] ??
    automationTitleOf(catalogue, key) ??
    key;
  const taskLabel = (key: string) => {
    const t = boardTasks.find((task) => String(task.number) === key);
    return t ? `#${key} ${t.title}` : `#${key}`;
  };

  const findingNames = FINDING_SEVERITIES.map(([severity]) => `review_findings.${severity}`);
  const automations = runsByAutomation(data.series);
  const statusSeries = RUN_STATUSES.map(([key, label, color, statuses]): ChartSeries => ({
    key,
    label,
    color,
    values: runsByStatusWeekly(data.series, statuses, data.buckets.length),
  }));

  return (
    <>
      <StatsSection
        id="stats.throughput"
        description={`Tasks created and finished each ${per}, and the period's finished tasks by label and suggested model tier, largest first. Epics aren't counted, and a task with several labels counts under each.`}
      >
        <Tiles>
          {kpi("Tasks finished", "tasks_completed", "up")}
          {kpi("Tasks created", "tasks_created")}
        </Tiles>
        <ChartCard id="stats.throughput.created-finished" title={`Created and finished per ${per}`}>
          <WeeklyBars
            buckets={data.buckets}
            integer
            format={count}
            label={`Tasks created and finished per ${per}`}
            series={[
              chartSeries(data, "tasks_created", "Created", SERIES_COLORS.muted, { zeros: true }),
              chartSeries(data, "tasks_completed", "Finished", SERIES_COLORS.primary, { zeros: true }),
            ]}
          />
        </ChartCard>
        <ChartCard id="stats.throughput.by-label" title="Finished tasks by label">
          <Breakdown
            rows={breakdownRows(data.breakdowns.completed_by_label, (key) => key, "No label")}
            label="Finished tasks by label"
            previousLabel={previousLabel}
          />
        </ChartCard>
        <ChartCard id="stats.throughput.by-tier" title="Finished tasks by suggested model tier">
          <Breakdown
            rows={breakdownRows(data.breakdowns.completed_by_tier, capitalize, "No tier suggested")}
            label="Finished tasks by suggested model tier"
            previousLabel={previousLabel}
          />
        </ChartCard>
      </StatsSection>

      {rest ? (
        <>
          <StatsSection
            id="stats.tokens"
            description={`What agents used on this board's tasks and runs, by the ${per} they used it. Cost is an API-equivalent estimate at ${priceSourceText(data.prices)}; a session shared by tasks counts once, under the one that linked it first.`}
          >
            <Tiles>
              {kpi("Estimated cost", "cost_usd.estimated")}
              <KpiTile
                label="Tokens"
                value={formatStatsValue(tokenTotals.total, "tokens")}
                change={changeVsPrevious(tokenTotals.total, tokenTotals.previousTotal)}
                previousLabel={previousLabel}
              />
              <KpiTile
                label="Cost per finished task"
                value={formatStatsValue(perTask.total, "usd")}
                change={changeVsPrevious(perTask.total, perTask.previousTotal)}
                better="down"
                previousLabel={previousLabel}
              />
              {kpi("Sail overhead", "cost_usd.sail")}
              <KpiTile
                label="Cache reads"
                value={cacheShare.total === null ? "–" : `${Math.round(cacheShare.total * 100)}% of input`}
                change={changeVsPrevious(cacheShare.total, cacheShare.previousTotal)}
                better="up"
                previousLabel={previousLabel}
              />
            </Tiles>
            <ChartCard id="stats.tokens.cost" title={`Estimated cost per ${per}, by harness`}>
              <WeeklyBars
                buckets={data.buckets}
                mode="stacked"
                format={(value) => formatStatsValue(value, "usd")}
                label={`Estimated cost per ${per}, by what ran the sessions`}
                series={COST_HARNESSES.map(([key, label, color]) =>
                  chartSeries(data, `cost_usd.harness.${key}`, label, color, { zeros: true }),
                )}
              />
            </ChartCard>
            <ChartCard id="stats.tokens.by-kind" title={`Tokens per ${per}, by kind`}>
              <WeeklyBars
                buckets={data.buckets}
                mode="stacked"
                format={(value) => formatStatsValue(value, "tokens")}
                label={`Tokens per ${per}, by kind`}
                series={TOKEN_KINDS.map(([key, label, color]) =>
                  chartSeries(data, `tokens.${key}`, label, color, { zeros: true }),
                )}
              />
              {(seriesOf(data, "tokens.unpriced").total ?? 0) > 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  {formatStatsValue(seriesOf(data, "tokens.unpriced").total, "tokens")} tokens were on models with no
                  price, so they aren't in the cost.
                </p>
              ) : null}
            </ChartCard>
            <ChartCard id="stats.tokens.cost-by-model" title="Cost by model">
              <Breakdown
                rows={breakdownRows(data.breakdowns.cost_by_model, (key) => key, "Unknown model")}
                label="Estimated cost by model"
                previousLabel={previousLabel}
                format={usd}
              />
            </ChartCard>
            <ChartCard id="stats.tokens.cost-by-harness" title="Cost by harness">
              <Breakdown
                rows={breakdownRows(data.breakdowns.cost_by_harness, sessionSource, "Unknown")}
                label="Estimated cost by what ran the sessions"
                previousLabel={previousLabel}
                format={usd}
              />
            </ChartCard>
            <ChartCard id="stats.tokens.board-runs" title="Cost of the board's runs">
              <Breakdown
                rows={breakdownRows(data.breakdowns.cost_by_purpose, purposeLabel, "Other")}
                label="Cost of Sail's automations and the board's own runs (review, import, Settings questions)"
                previousLabel={previousLabel}
                format={usd}
              />
            </ChartCard>
            <ChartCard id="stats.tokens.top-tasks" title="Top tasks by cost">
              <Breakdown
                rows={breakdownRows(data.breakdowns.cost_by_task, taskLabel, "No task")}
                label="The tasks that cost the most"
                previousLabel={previousLabel}
                format={usd}
              />
            </ChartCard>
          </StatsSection>

          <StatsSection
            id="stats.models"
            description="The period's finished tasks by the model that built them, within each suggested tier, so a cheaper model is weighed with the review and fixes it needed."
          >
            <div
              id="stats.models.compared"
              data-stats-nav="stats.models.compared"
              className={cn(CARD_CLASS, JUMP_TARGET_CLASS)}
            >
              <ModelsTable models={data.models} />
            </div>
          </StatsSection>

          <StatsSection
            id="stats.cycle-time"
            description={`Median time to finish the tasks that finished each ${per}. A gap is a ${per} where nothing finished.`}
          >
            <Tiles>
              {kpi("In progress to done", "cycle_time.in_progress_to_done", "down")}
              {kpi("Created to done", "cycle_time.created_to_done", "down")}
            </Tiles>
            <ChartCard id="stats.cycle-time.median" scaleSwitch title={`Median cycle time per ${per}`}>
              <TrendLine
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "ms")}
                label={`Median cycle time per ${per}`}
                durations
                series={[
                  chartSeries(data, "cycle_time.created_to_done", "Created to done", SERIES_COLORS.muted),
                  chartSeries(data, "cycle_time.in_progress_to_done", "In progress to done", SERIES_COLORS.primary),
                ]}
              />
            </ChartCard>
          </StatsSection>

          <StatsSection
            id="stats.flow"
            description={`Where work waits: how long tasks sat in each status before moving on, by the ${per} the stay ended, and how many were open at each ${per}'s end.`}
          >
            <Tiles>
              {kpi("Time in Planned", "time_in_status.planned.median", "down")}
              {kpi("Time in progress", "time_in_status.in_progress.median", "down")}
              {kpi("Time in review", "time_in_status.review.median", "down")}
              {kpi(
                "Open tasks now",
                "open_tasks.planned",
                undefined,
                sumTotals(
                  data,
                  OPEN_STATUSES.map(([status]) => `open_tasks.${status}`),
                ),
              )}
            </Tiles>
            <ChartCard id="stats.flow.median-time" scaleSwitch title="Median time in each status">
              <TrendLine
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "ms")}
                label={`Median time tasks spent in each status, per ${per}`}
                durations
                series={OPEN_STATUSES.map(([status, label, color]) =>
                  chartSeries(data, `time_in_status.${status}.median`, label, color),
                )}
              />
            </ChartCard>
            <ChartCard id="stats.flow.average-time" scaleSwitch title="Average time in each status">
              <TrendLine
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "ms")}
                label={`Average time tasks spent in each status, per ${per}`}
                durations
                series={OPEN_STATUSES.map(([status, label, color]) =>
                  chartSeries(data, `time_in_status.${status}.average`, label, color),
                )}
              />
            </ChartCard>
            <ChartCard id="stats.flow.open-tasks" title={`Open tasks at each ${per}'s end`}>
              <WeeklyBars
                buckets={data.buckets}
                mode="stacked"
                integer
                format={count}
                label={`Open tasks at the end of each ${per}, by status`}
                series={OPEN_STATUSES.map(([status, label, color]) =>
                  chartSeries(data, `open_tasks.${status}`, label, color, { zeros: true }),
                )}
              />
            </ChartCard>
          </StatsSection>

          <StatsSection
            id="stats.prs"
            description="Pull requests the board saw merge, commits that landed on each project's default branch, and how often local reviews looped."
          >
            <Tiles>
              {kpi("PRs merged", "prs_merged")}
              {kpi("Commits", "commits")}
              {kpi("Review rounds per task", "review_rounds_per_task", "down")}
              {kpi("Review findings", "review_findings.blocking", "down", sumTotals(data, findingNames))}
            </Tiles>
            <ChartCard id="stats.prs.merged" title={`PRs merged per ${per}`}>
              <WeeklyBars
                buckets={data.buckets}
                integer
                format={count}
                label={`PRs merged per ${per}`}
                series={[chartSeries(data, "prs_merged", "PRs merged", SERIES_COLORS.primary, { zeros: true })]}
              />
            </ChartCard>
            <ChartCard id="stats.prs.commits" title={`Commits per ${per}`}>
              <WeeklyBars
                buckets={data.buckets}
                integer
                format={count}
                label={`Commits on the default branch per ${per}`}
                series={[chartSeries(data, "commits", "Commits", SERIES_COLORS.primary, { zeros: true })]}
              />
              {data.notes.map((note) => (
                <p key={note} className="mt-2 text-xs text-muted-foreground">
                  {note}
                </p>
              ))}
            </ChartCard>
            <ChartCard id="stats.prs.review-rounds" title="Review rounds per finished task">
              <TrendLine
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "ratio")}
                label={`Average review rounds per finished task, per ${per}`}
                series={[chartSeries(data, "review_rounds_per_task", "Rounds per task", SERIES_COLORS.primary)]}
              />
            </ChartCard>
            <ChartCard id="stats.prs.findings" title="Review findings by severity">
              <WeeklyBars
                buckets={data.buckets}
                mode="stacked"
                integer
                format={count}
                label={`Review findings raised per ${per}, by severity`}
                series={FINDING_SEVERITIES.map(([severity, label, color]) =>
                  chartSeries(data, `review_findings.${severity}`, label, color, {
                    zeros: true,
                  }),
                )}
              />
            </ChartCard>
          </StatsSection>

          <StatsSection
            id="stats.pr-flow"
            description={`How merged PRs got there, by the ${per} the board saw them merge: how long they were open, and how much Sail had to review and fix.`}
          >
            <Tiles>
              {kpi("Open to merged", "pr_open_to_merged", "down")}
              {kpi("Sail reviews per PR", "sail.pr_review_rounds_per_pr", "down")}
              {kpi("Fix attempts per PR", "sail.fix_attempts_per_pr", "down")}
              {kpi("Sail gave up", "sail.gave_up", "down")}
            </Tiles>
            <ChartCard id="stats.pr-flow.open-to-merged" title="Median time from PR open to merged">
              <TrendLine
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "ms")}
                label={`Median time from a PR being linked to its merge, per ${per}`}
                durations
                series={[chartSeries(data, "pr_open_to_merged", "Open to merged", SERIES_COLORS.primary)]}
              />
            </ChartCard>
            <ChartCard id="stats.pr-flow.sail-rounds" title="Sail rounds per merged PR">
              <TrendLine
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "ratio")}
                label={`Average Sail review rounds and fix attempts per merged PR, per ${per}`}
                series={[
                  chartSeries(data, "sail.pr_review_rounds_per_pr", "Review rounds", SERIES_COLORS.info),
                  chartSeries(data, "sail.fix_attempts_per_pr", "Fix attempts", SERIES_COLORS.warning),
                ]}
              />
            </ChartCard>
            <ChartCard id="stats.pr-flow.gave-up" title="Sail gave up">
              <WeeklyBars
                buckets={data.buckets}
                mode="stacked"
                integer
                format={count}
                label={`Times Sail gave up on a PR per ${per}, by automation`}
                series={GAVE_UP.map(([automation, label, color]) =>
                  chartSeries(data, `sail.gave_up.${automation}`, label, color, { zeros: true }),
                )}
              />
            </ChartCard>
          </StatsSection>

          <StatsSection
            id="stats.sessions"
            description={`Agent sessions, by the ${per} they were first linked to a task, and what ran them over the whole period.`}
          >
            <Tiles>{kpi("Sessions started", "agent_sessions_started")}</Tiles>
            <ChartCard id="stats.sessions.started" title={`Sessions started per ${per}`}>
              <WeeklyBars
                buckets={data.buckets}
                integer
                format={count}
                label={`Agent sessions started per ${per}`}
                series={[
                  chartSeries(data, "agent_sessions_started", "Sessions", SERIES_COLORS.primary, { zeros: true }),
                ]}
              />
            </ChartCard>
            <ChartCard id="stats.sessions.by-harness" title="Sessions by harness">
              <Breakdown
                rows={breakdownRows(data.breakdowns.sessions_by_harness, sessionSource, "Unknown")}
                label="Agent sessions and T3 Code threads by what ran them"
                previousLabel={previousLabel}
              />
            </ChartCard>
          </StatsSection>

          <StatsSection id="stats.sail" description={`Runs by the ${per} they finished, and what they cost.`}>
            <Tiles>
              {kpi("Runs", "sail.runs")}
              {kpi("Retries after a failure", "sail.retries", "down")}
              {kpi("Cost", "sail.cost_usd")}
            </Tiles>
            <ChartCard id="stats.sail.outcomes" title="Runs by outcome">
              <WeeklyBars
                buckets={data.buckets}
                mode="stacked"
                integer
                format={count}
                label={`Sail runs per ${per}, by outcome`}
                series={statusSeries}
              />
            </ChartCard>
            {automations.length > 0 ? <AutomationTable rows={automations} /> : null}
            <ChartCard id="stats.sail.cost" title={`Cost per ${per}`}>
              <WeeklyBars
                buckets={data.buckets}
                format={(value) => formatStatsValue(value, "usd")}
                label={`Sail cost per ${per}`}
                series={[chartSeries(data, "sail.cost_usd", "Cost", SERIES_COLORS.primary, { zeros: true })]}
              />
            </ChartCard>
          </StatsSection>

          {data.machines.length > 0 ? (
            <StatsSection
              id="stats.fleet"
              description="Where the period's work ran. A task counts under the machine that held it when it finished; cost and runs count where they were spent."
            >
              <FleetTable rows={data.machines} />
            </StatsSection>
          ) : null}

          <StatsSection
            id="stats.friction"
            description={`Where agents got stuck or needed you, by the ${per} it happened. None of these is a failure on its own.`}
          >
            <Tiles>
              {kpi("Steps blocked", "friction.steps_blocked")}
              {kpi("Steps skipped", "friction.steps_skipped")}
              {kpi("Attention requests", "friction.attention_requests")}
              {kpi("Sail flags", "friction.sail_flags")}
              {kpi("Stalls", "friction.stalls.stale", undefined, sumTotals(data, STALL_NAMES))}
              {kpi("Runs cut short by a restart", "friction.runs_restarted")}
            </Tiles>
            <ChartCard id="stats.friction.steps" title="Blocked and skipped steps">
              <WeeklyBars
                buckets={data.buckets}
                integer
                format={count}
                label={`Steps marked blocked or skipped per ${per}`}
                series={[
                  chartSeries(data, "friction.steps_blocked", "Blocked", SERIES_COLORS.warning, { zeros: true }),
                  chartSeries(data, "friction.steps_skipped", "Skipped", SERIES_COLORS.muted, { zeros: true }),
                ]}
              />
            </ChartCard>
            <ChartCard id="stats.friction.attention" title="Asks for attention">
              <WeeklyBars
                buckets={data.buckets}
                integer
                format={count}
                label={`Attention requests and Sail flags per ${per}`}
                series={[
                  chartSeries(data, "friction.attention_requests", "Agent requests", SERIES_COLORS.info, {
                    zeros: true,
                  }),
                  chartSeries(data, "friction.sail_flags", "Sail flags", SERIES_COLORS.warning, {
                    zeros: true,
                  }),
                ]}
              />
            </ChartCard>
            <ChartCard id="stats.friction.stalls" title="Stalls and restarts">
              <WeeklyBars
                buckets={data.buckets}
                integer
                format={count}
                label={`Stalled tasks and runs cut short by a restart, per ${per}`}
                series={[
                  chartSeries(data, "friction.stalls.stale", "Quiet too long", SERIES_COLORS.warning, { zeros: true }),
                  chartSeries(data, "friction.stalls.waiting", "Waiting on input", SERIES_COLORS.info, { zeros: true }),
                  chartSeries(data, "friction.runs_restarted", "Runs cut short", SERIES_COLORS.error, { zeros: true }),
                ]}
              />
            </ChartCard>
          </StatsSection>
        </>
      ) : null}
    </>
  );
}

/** Sorted bars for a breakdown, or a line saying nothing fell in it. */
function Breakdown({
  rows,
  label,
  previousLabel,
  format,
}: {
  rows: ReturnType<typeof breakdownRows>;
  label: string;
  previousLabel: string;
  format?: (value: number) => string;
}) {
  if (rows.length === 0) return <p className="text-xs text-muted-foreground">Nothing in this period.</p>;
  return (
    <SortedBars
      rows={rows}
      color={SERIES_COLORS.primary}
      label={label}
      previousLabel={previousLabel}
      {...(format ? { format } : {})}
    />
  );
}

/** A section of the page, titled as the rail lists it. Its id is the anchor a rail jump or the URL hash scrolls to. */
function StatsSection({ id, description, children }: { id: StatsSectionId; description: string; children: ReactNode }) {
  return (
    <section id={id} data-stats-nav={id} aria-labelledby={`${id}-title`} className={cn("space-y-3", JUMP_TARGET_CLASS)}>
      <div>
        <h2 id={`${id}-title`} className="text-base font-semibold">
          {statsSection(id).label}
        </h2>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}

const CARD_CLASS = "rounded-xl border border-border/60 bg-card-faint-40 p-4";
// A jump lands a little below the scroll area's top edge rather than flush against it.
const JUMP_TARGET_CLASS = "scroll-mt-4";

function Tiles({ children }: { children: ReactNode }) {
  return <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{children}</div>;
}

/**
 * A chart's card. It holds the chart's remembered choices (hidden series, scale), so the header's Linear / Log switch
 * (`scaleSwitch`, for duration lines) and the chart's legend share them.
 */
function ChartCard({
  id,
  title,
  scaleSwitch = false,
  children,
}: {
  id: StatsCardId;
  title: string;
  scaleSwitch?: boolean;
  children: ReactNode;
}) {
  const prefs = useChartPrefs(id);
  return (
    <div id={id} data-stats-nav={id} className={cn(CARD_CLASS, JUMP_TARGET_CLASS)}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {scaleSwitch ? (
          <ToggleGroup
            aria-label="Y-axis scale"
            value={[prefs.prefs.scale]}
            onValueChange={(next) => {
              if (next[0] === "linear" || next[0] === "log") prefs.setScale(next[0]);
            }}
          >
            <Toggle value="linear">Linear</Toggle>
            <Toggle value="log">Log</Toggle>
          </ToggleGroup>
        ) : null}
      </div>
      <ChartPrefsContext value={prefs}>{children}</ChartPrefsContext>
    </div>
  );
}

/**
 * One row per machine and this board. Fixed columns, numbers and headers right-aligned, so the figures line up down
 * the table; it narrows rather than scrolling, and below 35rem the cost bar goes.
 */
function FleetTable({ rows }: { rows: ReadonlyArray<StatsMachineRow> }) {
  const maxCost = Math.max(0, ...rows.map((row) => row.costUsd));
  const count = (n: number) => formatStatsValue(n, "count");
  const narrow = "w-20 @min-[44rem]:w-28 @max-[35rem]:w-12";
  const cell = "ps-3 py-1.5 @max-[35rem]:ps-2";
  return (
    <div
      id="stats.fleet.where"
      data-stats-nav="stats.fleet.where"
      className={cn(CARD_CLASS, JUMP_TARGET_CLASS, "@container")}
    >
      <h3 className="mb-2 text-sm font-medium">Where work ran</h3>
      <table className="w-full table-fixed text-xs">
        <colgroup>
          <col />
          <col className={narrow} />
          <col className="w-45 @max-[35rem]:w-14" />
          <col className={narrow} />
          <col className={narrow} />
        </colgroup>
        <thead className="text-muted-foreground">
          <tr className="align-bottom">
            <th scope="col" className="py-1 pe-3 text-start font-normal @max-[35rem]:pe-2">
              Machine
            </th>
            {/* Short headers on a narrow card, so the machine's name keeps some room. */}
            {(
              [
                ["Tasks finished", "Tasks"],
                ["Estimated cost", "Cost"],
                ["Sail runs", "Runs"],
                ["Failed runs", "Failed"],
              ] as const
            ).map(([label, short]) => (
              <th key={label} scope="col" className="ps-3 py-1 text-end font-normal @max-[35rem]:ps-2">
                <span className="@min-[44rem]:whitespace-nowrap @max-[35rem]:hidden">{label}</span>
                <abbr title={label} className="hidden no-underline @max-[35rem]:inline">
                  {short}
                </abbr>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id ?? "board"} className="border-t border-border/40">
              <th scope="row" className="py-1.5 pe-3 text-start font-normal break-words @max-[35rem]:pe-2">
                {row.name}
              </th>
              <td className={cn(cell, "text-end tabular-nums")}>{count(row.tasksFinished)}</td>
              <td className={cell}>
                <CostBarCell value={row.costUsd} max={maxCost} />
              </td>
              <td className={cn(cell, "text-end tabular-nums")}>{count(row.sailRuns)}</td>
              <td className={cn(cell, "text-end tabular-nums")}>{count(row.failedRuns)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AutomationTable({ rows }: { rows: ReturnType<typeof runsByAutomation> }) {
  const catalogue = useSailOverview().data?.automations ?? [];
  return (
    <div
      id="stats.sail.by-automation"
      data-stats-nav="stats.sail.by-automation"
      className={cn(CARD_CLASS, JUMP_TARGET_CLASS, "overflow-x-auto")}
    >
      <h3 className="mb-2 text-sm font-medium">Runs by automation</h3>
      <table className="w-full text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th scope="col" className="py-1 pe-3 text-start font-normal">
              Automation
            </th>
            {RUN_STATUSES.map(([key, label]) => (
              <th key={key} scope="col" className="px-3 py-1 text-end font-normal">
                {label}
              </th>
            ))}
            <th scope="col" className="ps-3 py-1 text-end font-normal">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.automation} className="border-t border-border/40">
              <th scope="row" className="py-1.5 pe-3 text-start font-normal">
                {automationTitleOf(catalogue, row.automation)}
              </th>
              {RUN_STATUSES.map(([key, , , statuses]) => (
                <td key={key} className="px-3 py-1.5 text-end tabular-nums">
                  {runsInStatuses(row, statuses)}
                </td>
              ))}
              <td className="ps-3 py-1.5 text-end font-medium tabular-nums">{row.total}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
