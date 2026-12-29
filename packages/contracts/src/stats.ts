import { z } from "zod";
import { PriceSource } from "./providers/modelPricing.ts";
import { parseProjectScope } from "./savedViews.ts";

// Weekly trends over the board's history, or daily for a single week (docs/features/stats.md).

/** The periods the stats view offers, in weeks. One week is charted by day, the others by week. */
export const STATS_PERIODS = [1, 4, 12, 52] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];

/**
 * `GET /api/stats` query: the period in weeks and, optionally, some projects: `projectIds` is a comma list, and
 * `projectId` one project (the older form, kept as an alias). Parsed to the list of ids; empty is the whole board.
 */
export const StatsQuery = z
  .object({
    weeks: z.coerce
      .number()
      .int()
      .refine((n): n is StatsPeriod => (STATS_PERIODS as readonly number[]).includes(n), {
        message: `weeks must be one of ${STATS_PERIODS.join(", ")}`,
      })
      .default(12),
    projectId: z.string().min(1).optional(),
    projectIds: z.string().optional(),
  })
  .transform(({ weeks, projectId, projectIds }) => ({
    weeks,
    projectIds: parseProjectScope([projectIds, projectId].filter(Boolean).join(",")),
  }));
export type StatsQuery = z.infer<typeof StatsQuery>;

/**
 * How a series' values read: a count of things, a duration in milliseconds, dollars, an average of counts, or tokens.
 */
export const StatsUnit = z.enum(["count", "ms", "usd", "ratio", "tokens"]);
export type StatsUnit = z.infer<typeof StatsUnit>;

/**
 * One calendar week, Monday 00:00 to the next Monday 00:00 in the server's local time, as instants; or one day, midnight
 * to midnight, when the response's `bucket` is "day".
 */
export const StatsBucket = z.object({
  start: z.string(),
  end: z.string(),
});
export type StatsBucket = z.infer<typeof StatsBucket>;

/** What a bucket spans: a calendar week, or a day for the one-week period. */
export const StatsBucketKind = z.enum(["day", "week"]);
export type StatsBucketKind = z.infer<typeof StatsBucketKind>;

export const StatsSeries = z.object({
  unit: StatsUnit,
  /**
   * One value per bucket, oldest first. Counts and costs are 0 in a quiet bucket; durations and ratios are null when
   * nothing in the bucket had one.
   */
  values: z.array(z.number().nullable()),
  /**
   * Over the whole period: the sum for counts and costs, the median for durations, the mean for ratios. A series that
   * is a level rather than events (`open_tasks.<status>`) has where the period ended, and its previous where that did.
   */
  total: z.number().nullable(),
  /** The same for the period of equal length just before it, for comparison. */
  previousTotal: z.number().nullable(),
});
export type StatsSeries = z.infer<typeof StatsSeries>;

/** One row of a breakdown: how much fell under `key` in the period (in the breakdown's unit), and in the one before it. */
export const StatsBreakdownItem = z.object({
  /** Null for "none": a task without that label or tier. */
  key: z.string().nullable(),
  total: z.number(),
  previousTotal: z.number(),
});
export type StatsBreakdownItem = z.infer<typeof StatsBreakdownItem>;

/** A count, or dollars or tokens (`unit`), split by a category over the whole period (not per bucket), largest first. */
export const StatsBreakdown = z.object({
  unit: StatsUnit,
  items: z.array(StatsBreakdownItem),
});
export type StatsBreakdown = z.infer<typeof StatsBreakdown>;

/**
 * The part of a task's life its usage went to (stats.md#model-comparison): planning, building, review (the user's,
 * the board reviewer's and Review PRs'), Fix PRs' fixes, and other runs on it (import, ask, custom automations), which
 * count toward the task's cost but have no bar of their own.
 */
export const MODEL_PHASES = ["plan", "build", "review", "fixes", "other"] as const;
export const ModelPhase = z.enum(MODEL_PHASES);
export type ModelPhase = z.infer<typeof ModelPhase>;

/** One model's part of a phase's cost across a group's tasks. */
export const ModelShare = z.object({
  /** The model, normalised (`claude-opus-5-5`); null when the usage didn't name one. */
  model: z.string().nullable(),
  /** Its fraction of the phase's cost, 0 to 1; a phase's shares add up to 1. Largest first. */
  share: z.number(),
});
export type ModelShare = z.infer<typeof ModelShare>;

/** What one phase cost a group's tasks: the mean per task (0 for a task without it), and which models spent it. */
export const ModelPhaseCost = z.object({
  meanCostUsd: z.number(),
  models: z.array(ModelShare),
});
export type ModelPhaseCost = z.infer<typeof ModelPhaseCost>;

/**
 * Tasks finished in the period with the same suggested tier and build model (and, grouped by pair, plan model), and
 * what they cost and took. Costs are API-equivalent estimates of priced usage; unpriced tokens are left out.
 */
export const ModelComparisonGroup = z.object({
  /** The tasks' suggested tier (`light`, `standard`, `deep`); null for tasks without one. */
  tier: z.string().nullable(),
  /**
   * The model that did most of the planning; null in the build-model grouping, for tasks with no planning cost, and when
   * the planning usage named no model (then `phases.plan` has a cost).
   */
  planModel: z.string().nullable(),
  /** The model the task was built with; null when its build usage named none. */
  buildModel: z.string().nullable(),
  tasks: z.number().int(),
  /** The median of the tasks' whole cost, every phase included. Null when none of them had a priced cost. */
  medianCostUsd: z.number().nullable(),
  /** The mean cost per task of each phase, with the models that spent it; the means add up to the mean whole cost. */
  phases: z.record(ModelPhase, ModelPhaseCost),
  /** The median time from the first move to In Progress of the task's last cycle to Done; null when none had one. */
  inProgressToDoneMs: z.number().nullable(),
  /** The mean number of local review rounds per task. */
  reviewRoundsPerTask: z.number(),
  /** The mean number of blocking and major findings per task, from its local reviews. */
  seriousFindingsPerTask: z.number(),
  /** The fraction of tasks moved from Review back to In Progress at least once, 0 to 1. */
  sentBackShare: z.number(),
  /** The mean number of Fix PRs attempts per task, on all its PRs. */
  fixAttemptsPerTask: z.number(),
});
export type ModelComparisonGroup = z.infer<typeof ModelComparisonGroup>;

/**
 * Finished tasks compared by the model that built them, within each suggested tier, two ways so the client can switch
 * without asking again. Groups are in tier order (light, standard, deep, none), most tasks first within a tier. Tasks
 * with no build phase (no succeeded Start planned run and no usage counted as building it: stats.md#phases) are left
 * out; `skipped` says how many.
 */
export const StatsModelComparison = z.object({
  /** One group per tier and build model. */
  byBuild: z.array(ModelComparisonGroup),
  /** One group per tier, plan model and build model. */
  byPlanAndBuild: z.array(ModelComparisonGroup),
  /** Tasks finished in the period that aren't compared, having no build phase. */
  skipped: z.number().int(),
});
export type StatsModelComparison = z.infer<typeof StatsModelComparison>;

/**
 * Where the period's work ran: one row for this board (`id` null) and one per connected machine. Empty when the board
 * has no machines set up, so a client shows no Fleet section at all.
 */
export const StatsMachineRow = z.object({
  /**
   * The machine's id; null for this board. A machine no longer set up keeps its row while it has work in the period:
   * its id from its runs, or `name:<name>` for tasks it finished, since the Logbook names machines only.
   */
  id: z.string().nullable(),
  name: z.string(),
  /** Tasks finished (as `tasks_completed`) while the machine held them; this board's row has the rest. */
  tasksFinished: z.number().int(),
  /** API-equivalent cost of the token usage it read, priced as `cost_usd.estimated`. */
  costUsd: z.number(),
  /** Real Sail runs it made, as `sail.runs` counts them, and how many of those failed. */
  sailRuns: z.number().int(),
  failedRuns: z.number().int(),
});
export type StatsMachineRow = z.infer<typeof StatsMachineRow>;

/**
 * Stats by week, or by day for a one-week period. `series` is a map by name, so a new metric is a new key and never a change to the shape. Names are
 * stable ids (`tasks_completed`, `sail.runs.<automation>.<status>`); labels are the client's to write. Fixed
 * series are always present; per-automation ones only when the automation ran in the two periods. `breakdowns` is
 * the same idea for splits of the period by category (`completed_by_label`), also keyed by stable name.
 */
export const StatsResponse = z.object({
  weeks: z.number().int(),
  /** What a bucket is: a calendar week, or a day when `weeks` is 1 (then 7 buckets, the last 7 days ending today). */
  bucket: StatsBucketKind,
  /** The period as instants: the first bucket's start to the last bucket's end. */
  from: z.string(),
  to: z.string(),
  /** Where the previous period begins; it ends at `from`. */
  previousFrom: z.string(),
  /** The projects the numbers cover, in the order asked for; empty for the whole board. */
  projects: z.array(z.object({ id: z.string(), title: z.string() })),
  buckets: z.array(StatsBucket),
  series: z.record(z.string(), StatsSeries),
  breakdowns: z.record(z.string(), StatsBreakdown),
  /** The tasks finished in the period compared by the model that built them (current period only). */
  models: StatsModelComparison,
  /** Where the period's work ran, this board first; empty when no machines are set up. */
  machines: z.array(StatsMachineRow),
  /** Things a reader should know about the numbers, e.g. a project whose git history couldn't be read. */
  notes: z.array(z.string()),
  /** Where the cost series' prices came from, for the Tokens & cost footnote. */
  prices: PriceSource,
  /**
   * Machines are being asked what they made and used since they were last read. The numbers are what was stored before;
   * `stats.changed` says when to read them again.
   */
  readingMachines: z.boolean(),
});
export type StatsResponse = z.infer<typeof StatsResponse>;
