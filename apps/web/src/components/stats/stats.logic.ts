import { zonedFormat } from "~/lib/boardClock.logic";
import { formatTokens } from "~/components/task/usage.logic";
import {
  STATS_PERIODS,
  type StatsBreakdown,
  type StatsBucket,
  type StatsBucketKind,
  type StatsPeriod,
  type StatsResponse,
  type StatsUnit,
} from "@repo/contracts";

/** The period shown when `?weeks=` is missing or isn't one the API takes. */
export const DEFAULT_STATS_PERIOD: StatsPeriod = 12;

/** `?weeks=` as a period, or the default for anything else. */
export function parseStatsPeriod(value: unknown): StatsPeriod {
  const n = Number(value);
  return STATS_PERIODS.find((period) => period === n) ?? DEFAULT_STATS_PERIOD;
}

/**
 * Round tick values from 0 up to a "nice" ceiling at or above `max`, about `count` of them. A flat zero series still
 * gets a scale so its chart has an axis.
 */
export function niceScale(max: number, count = 4, integer = false): { max: number; ticks: number[] } {
  if (!Number.isFinite(max) || max <= 0) return { max: 1, ticks: [0, 1] };
  const rough = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const residual = rough / magnitude;
  const nice = (residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10) * magnitude;
  // Counts are whole, so a step below 1 would label 0.5 as "1" twice.
  const step = integer ? Math.max(1, nice) : nice;
  const top = Number((Math.ceil(max / step - 1e-9) * step).toPrecision(12));
  const ticks: number[] = [];
  // Counting steps rather than adding to a float keeps 0.1 + 0.2 style drift out of the labels.
  for (let i = 0; i * step <= top + step / 1e6; i++) ticks.push(Number((i * step).toPrecision(12)));
  return { max: top, ticks };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const DURATION_STEPS = [1, 5, 10, 15, 30, 60, 120, 240, 360, 720, 1440, 2880, 10080, 20160, 43200].map(
  (m) => m * 60_000,
);

/** Like `niceScale`, but with ticks on durations people count in (30m, 2h, 1d, 1w) rather than round milliseconds. */
export function niceDurationScale(max: number, count = 4): { max: number; ticks: number[] } {
  if (!Number.isFinite(max) || max <= 0) return { max: 60_000, ticks: [0, 60_000] };
  const step = DURATION_STEPS.find((candidate) => Math.ceil(max / candidate) <= count);
  if (step === undefined) {
    // Longer than the table: round multiples of the largest step.
    const largest = DURATION_STEPS.at(-1)!;
    const scale = niceScale(max / largest, count);
    return { max: scale.max * largest, ticks: scale.ticks.map((t) => t * largest) };
  }
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= top; t += step) ticks.push(t);
  return { max: top, ticks };
}

const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** The log axis' ticks: each about a few times the last, so they spread evenly and read as round durations. */
const LOG_DURATION_TICKS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 12 * HOUR, 2 * DAY, WEEK, 4 * WEEK, 16 * WEEK];

/**
 * A log scale for durations: from the tick at or below the smallest value to the tick at or above the largest, with
 * the ticks between. Values below the floor sit on it. Always spans at least two ticks, so the axis has a height.
 */
export function niceLogDurationScale(min: number, max: number): { min: number; max: number; ticks: number[] } {
  const ticks = LOG_DURATION_TICKS;
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= 0)
    return { min: ticks[0]!, max: ticks[2]!, ticks: ticks.slice(0, 3) };
  let lo = ticks.findLastIndex((t) => t <= Math.max(min, 0));
  if (lo < 0) lo = 0;
  let hi = ticks.findIndex((t) => t >= max);
  if (hi < 0) hi = ticks.length - 1;
  if (hi <= lo) {
    if (hi < ticks.length - 1) hi = lo + 1;
    else lo = hi - 1;
  }
  const top = Math.max(ticks[hi]!, max);
  return { min: ticks[lo]!, max: top, ticks: ticks.slice(lo, hi + 1) };
}

/** A log axis tick: whole weeks as weeks ("1w", "4w"), anything shorter as a duration. */
export function formatLogDurationTick(ms: number): string {
  return ms >= WEEK && ms % WEEK === 0 ? `${ms / WEEK}w` : formatDuration(ms);
}

/** Whether a series has anything to draw in the period: a value that isn't null or zero. */
export function hasData(values: ReadonlyArray<number | null>): boolean {
  return values.some((v) => v !== null && v !== 0);
}

/**
 * The series a chart draws and lists: those with something in the period. When none has, all of them, so a quiet
 * chart keeps its axis, legend and table.
 */
export function seriesInUse<T extends { values: ReadonlyArray<number | null> }>(series: ReadonlyArray<T>): T[] {
  const used = series.filter((s) => hasData(s.values));
  return used.length > 0 ? used : [...series];
}

/**
 * Stored hidden series resolved against the ones drawn now: keys for series no longer drawn are dropped, and if
 * that would hide everything, nothing is hidden.
 */
export function resolveHidden(stored: ReadonlyArray<string>, drawn: ReadonlyArray<string>): string[] {
  const hidden = stored.filter((key, i) => drawn.includes(key) && stored.indexOf(key) === i);
  return hidden.length >= drawn.length ? [] : hidden;
}

/**
 * What to store after a legend click: the new hidden list, plus stored keys for series not drawn this period, so a
 * series hidden before stays hidden when it has data again.
 */
export function keepUndrawnHidden(
  stored: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
  drawn: ReadonlyArray<string>,
): string[] {
  return [...new Set([...stored.filter((key) => !drawn.includes(key)), ...next])];
}

/**
 * A legend click: hides `key` or shows it again. Null when it would hide the last series still on, which is refused.
 */
export function toggleHidden(
  hidden: ReadonlyArray<string>,
  key: string,
  drawn: ReadonlyArray<string>,
): string[] | null {
  if (hidden.includes(key)) return hidden.filter((k) => k !== key);
  const on = drawn.filter((k) => !hidden.includes(k));
  if (on.length <= 1 && on.includes(key)) return null;
  return [...hidden, key];
}

export type ChartScale = "linear" | "log";

export type ChartPrefs = { hidden: string[]; scale: ChartScale };

export const DEFAULT_CHART_PREFS: ChartPrefs = { hidden: [], scale: "linear" };

/** The id a chart's card had before Autopilot became Sail (ADR 0024), where its preferences may still be stored. */
export const legacyChartId = (id: string): string =>
  id.replace(/^stats\.sail\./, "stats.autopilot.").replace(/\.sail-rounds$/, ".autopilot-rounds");

/** A chart's stored preferences, tolerating anything a hand edit or an older build left behind. */
export function parseChartPrefs(raw: string | null): ChartPrefs {
  if (!raw) return DEFAULT_CHART_PREFS;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return DEFAULT_CHART_PREFS;
  }
  if (typeof value !== "object" || value === null) return DEFAULT_CHART_PREFS;
  const { hidden, scale } = value as Record<string, unknown>;
  return {
    // Series were renamed with their charts, and hidden ones are stored by name.
    hidden: Array.isArray(hidden)
      ? hidden
          .filter((k): k is string => typeof k === "string")
          .map((k) => k.replace(/(?<=^|\.)autopilot(?=[._]|$)/, "sail"))
      : [],
    scale: scale === "log" ? "log" : "linear",
  };
}

/** A duration as its two leading units: "2d 4h", "3h 20m", "45m", "30s". */
export function formatDuration(ms: number): string {
  if (ms < MINUTE) return `${Math.round(ms / 1000)}s`;
  // Whole minutes first, so 59.6 minutes becomes "1h" and not "60m" or "1h 60m".
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) {
    const m = minutes % 60;
    return m === 0 ? `${minutes / 60}h` : `${Math.floor(minutes / 60)}h ${m}m`;
  }
  const totalHours = Math.round(ms / HOUR);
  const h = totalHours % 24;
  return h === 0 ? `${totalHours / 24}d` : `${Math.floor(totalHours / 24)}d ${h}h`;
}

/** A series value as the page writes it. `null` (nothing in the week) reads as a dash. */
export function formatStatsValue(value: number | null, unit: StatsUnit): string {
  if (value === null) return "–";
  switch (unit) {
    case "ms":
      return formatDuration(value);
    case "usd":
      return value < 10 ? `$${value.toFixed(2)}` : `$${Math.round(value).toLocaleString("en-US")}`;
    case "ratio":
      // Up to two decimals, so small axis steps (0.05) stay distinct; 1.5 stays "1.5".
      return value < 10 ? String(Number(value.toFixed(2))) : String(Math.round(value));
    case "count":
      return Math.round(value).toLocaleString("en-US");
    case "tokens":
      return formatTokens(value);
  }
}

/** Dollars rounded to the dollar, for a table's cost column, where every row should read alike: "$0", "$1,204". */
export function formatWholeDollars(value: number): string {
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

export type StatsChange = {
  /** "+12%", "−8%", "no change", or "new" when there was nothing before. */
  label: string;
  direction: "up" | "down" | "flat";
};

/** How `total` compares with `previousTotal`: a percentage, or null when either side has no value to compare. */
export function changeVsPrevious(total: number | null, previousTotal: number | null): StatsChange | null {
  if (total === null || previousTotal === null) return null;
  if (previousTotal === 0)
    return total === 0 ? { label: "no change", direction: "flat" } : { label: "new", direction: "up" };
  const percent = Math.round(((total - previousTotal) / Math.abs(previousTotal)) * 100);
  if (percent === 0) return { label: "no change", direction: "flat" };
  return {
    label: `${percent > 0 ? "+" : "−"}${Math.abs(percent)}%`,
    direction: percent > 0 ? "up" : "down",
  };
}

const SHORT_DATE = zonedFormat("en-US", {
  month: "short",
  day: "numeric",
});

const WEEKDAY = zonedFormat("en-US", { weekday: "short" });

const FULL_DAY = zonedFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});

const DAY_OF_MONTH = zonedFormat("en-US", { day: "numeric" });

/**
 * A bucket's start as "Oct 6" for a week or "Mon 13" for a day: its label on an axis and in a table. Buckets start at
 * midnight on the board's clock, so `timeZone` is the board's when it has one of its own.
 */
export function bucketLabel(bucket: StatsBucket, kind: StatsBucketKind = "week", timeZone?: string): string {
  const start = new Date(bucket.start);
  if (kind !== "day") return SHORT_DATE(timeZone).format(start);
  // Spelled out so the weekday leads in any locale's ordering: "Mon 13".
  return `${WEEKDAY(timeZone).format(start)} ${DAY_OF_MONTH(timeZone).format(start)}`;
}

/** What a bucket is called in a tooltip: "Week of Oct 6" or "Mon, Oct 13", marked partial for the current (last) one. */
export function bucketTitle(
  bucket: StatsBucket,
  index: number,
  count: number,
  kind: StatsBucketKind = "week",
  timeZone?: string,
): string {
  const start = new Date(bucket.start);
  const name = kind === "day" ? FULL_DAY(timeZone).format(start) : `Week of ${SHORT_DATE(timeZone).format(start)}`;
  return `${name}${index === count - 1 ? " (so far)" : ""}`;
}

/** What the comparison tiles compare against: "previous week" for a day-by-day week, else "previous 12 weeks". */
export function previousPeriodLabel(data: Pick<StatsResponse, "bucket" | "weeks">): string {
  return data.bucket === "day" ? "previous week" : `previous ${data.weeks} weeks`;
}

/** The period as the empty-board message names it: "the last 7 days" or "the last 12 weeks". */
export function periodLabel(data: Pick<StatsResponse, "bucket" | "weeks">): string {
  return data.bucket === "day" ? "the last 7 days" : `the last ${data.weeks} weeks`;
}

/** The indices of the buckets that get an axis label: spread out so 52 weeks don't collide, always the last. */
export function axisLabelIndices(length: number, maxLabels = 6): number[] {
  if (length <= 0) return [];
  const stride = Math.ceil(length / maxLabels);
  const indices: number[] = [];
  // Counted back from the last bucket, so the current week is always labelled.
  for (let i = length - 1; i >= 0; i -= stride) indices.unshift(i);
  return indices;
}

/** A series' weekly values with nulls as zero, for bars. */
export function valuesOrZero(values: ReadonlyArray<number | null>): number[] {
  return values.map((v) => v ?? 0);
}

export type AutomationRuns = {
  automation: string;
  /** Finished runs by final status. */
  byStatus: Record<string, number>;
  total: number;
};

const RUNS_PREFIX = "sail.runs.";

/** Runs per automation over the period, from the `sail.runs.<automation>.<status>` series, busiest first. */
export function runsByAutomation(series: StatsResponse["series"]): AutomationRuns[] {
  const rows = new Map<string, AutomationRuns>();
  for (const [name, s] of Object.entries(series)) {
    if (!name.startsWith(RUNS_PREFIX)) continue;
    const rest = name.slice(RUNS_PREFIX.length);
    const dot = rest.lastIndexOf(".");
    if (dot <= 0) continue;
    const automation = rest.slice(0, dot);
    const status = rest.slice(dot + 1);
    const count = s.total ?? 0;
    const row = rows.get(automation) ?? { automation, byStatus: {}, total: 0 };
    row.byStatus[status] = (row.byStatus[status] ?? 0) + count;
    row.total += count;
    rows.set(automation, row);
  }
  return [...rows.values()]
    .filter((row) => row.total > 0)
    .sort((a, b) => b.total - a.total || a.automation.localeCompare(b.automation));
}

/** Weekly run counts for a group of statuses across every automation, from the same series. */
export function runsByStatusWeekly(
  series: StatsResponse["series"],
  statuses: ReadonlyArray<string>,
  weeks: number,
): number[] {
  const out = Array.from({ length: weeks }, () => 0);
  for (const [name, s] of Object.entries(series)) {
    if (!name.startsWith(RUNS_PREFIX) || !statuses.some((status) => name.endsWith(`.${status}`))) continue;
    s.values.forEach((v, i) => {
      if (i < weeks) out[i] = (out[i] ?? 0) + (v ?? 0);
    });
  }
  return out;
}

/** A row's runs in a group of statuses. */
export function runsInStatuses(row: AutomationRuns, statuses: ReadonlyArray<string>): number {
  return statuses.reduce((sum, status) => sum + (row.byStatus[status] ?? 0), 0);
}

const OPEN_TASKS_PREFIX = "open_tasks.";

/**
 * Whether every series the page charts is quiet: nothing created, finished, merged, run or started in the period. The
 * open-task levels are left out: they say what is on the board, not that anything happened.
 */
export function isQuiet(series: StatsResponse["series"]): boolean {
  return Object.entries(series).every(
    ([name, s]) => name.startsWith(OPEN_TASKS_PREFIX) || ((s.total ?? 0) === 0 && (s.previousTotal ?? 0) === 0),
  );
}

export type BreakdownRow = {
  key: string;
  label: string;
  value: number;
  /** The same category in the previous period. */
  previous: number;
  /** The row adds up several categories, so it may be longer than the rows above it. */
  folded?: boolean;
};

/**
 * A breakdown's rows for sorted bars: the categories that have something in the period, largest first, with the tail
 * past `limit` folded into one "Other" row. `labelOf` names a key, and null (the "none" category) gets `noneLabel`.
 */
export function breakdownRows(
  breakdown: StatsBreakdown | undefined,
  labelOf: (key: string) => string,
  noneLabel: string,
  limit = 8,
): BreakdownRow[] {
  const rows = (breakdown?.items ?? [])
    .filter((item) => item.total > 0)
    .map((item) => ({
      key: item.key ?? "",
      label: item.key === null ? noneLabel : labelOf(item.key),
      value: item.total,
      previous: item.previousTotal,
    }));
  // The service sorts them already; sorting here keeps the chart right whatever order a client hands it.
  rows.sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  if (rows.length <= limit) return rows;
  const rest = rows.slice(limit - 1);
  return [
    ...rows.slice(0, limit - 1),
    {
      key: "\u0000other",
      label: `Other (${rest.length})`,
      value: rest.reduce((sum, r) => sum + r.value, 0),
      previous: rest.reduce((sum, r) => sum + r.previous, 0),
      folded: true,
    },
  ];
}
