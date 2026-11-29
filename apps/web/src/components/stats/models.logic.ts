import type { ModelComparisonGroup, ModelPhase, StatsModelComparison } from "@repo/contracts";
import { formatStatsValue } from "./stats.logic";

/** How the Models table groups tasks: by the model that built them, or by the plan → build pair. */
export type ModelGrouping = "build" | "pair";

export const MODEL_METRICS = [
  { key: "inProgressToDone", label: "In progress → done", short: "In progress → done", tiny: "To done" },
  { key: "reviewRounds", label: "Review rounds", short: "Review rounds", tiny: "Rounds" },
  { key: "seriousFindings", label: "Blocking + major findings", short: "Serious findings", tiny: "Findings" },
  { key: "sentBack", label: "Sent back from review", short: "Sent back", tiny: "Sent back" },
  { key: "fixAttempts", label: "Fix attempts", short: "Fix attempts", tiny: "Fixes" },
] as const;

export type ModelMetric = (typeof MODEL_METRICS)[number]["key"];

export type ModelsPrefs = { grouping: ModelGrouping; metric: ModelMetric };

export const DEFAULT_MODELS_PREFS: ModelsPrefs = { grouping: "build", metric: "reviewRounds" };

/** The remembered grouping and metric; anything missing or unknown falls back to the default. */
export function parseModelsPrefs(raw: string | null): ModelsPrefs {
  let value: unknown;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    return DEFAULT_MODELS_PREFS;
  }
  const object = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const grouping = object.grouping === "pair" || object.grouping === "build" ? object.grouping : "build";
  const metric = MODEL_METRICS.some((m) => m.key === object.metric)
    ? (object.metric as ModelMetric)
    : DEFAULT_MODELS_PREFS.metric;
  return { grouping, metric };
}

/** A metric of a group as the table writes it. */
export function formatModelMetric(group: ModelComparisonGroup, metric: ModelMetric): string {
  switch (metric) {
    case "inProgressToDone":
      return formatStatsValue(group.inProgressToDoneMs, "ms");
    case "reviewRounds":
      return group.reviewRoundsPerTask.toFixed(1);
    case "seriousFindings":
      return group.seriousFindingsPerTask.toFixed(1);
    case "sentBack":
      return `${Math.round(group.sentBackShare * 100)}%`;
    case "fixAttempts":
      return group.fixAttemptsPerTask.toFixed(1);
  }
}

/** The phases that get a bar segment and a column in a row's breakdown; `other` counts toward the total only. */
export const BAR_PHASES = ["plan", "build", "review", "fixes"] as const satisfies ReadonlyArray<ModelPhase>;

/** A group's mean cost per task, every phase included: what the phase means add up to. */
export function meanCost(group: ModelComparisonGroup): number {
  return Object.values(group.phases).reduce((sum, phase) => sum + (phase?.meanCostUsd ?? 0), 0);
}

/**
 * Each bar phase's share of the group's mean cost, 0 to 1. `other` has no segment, so the shares can add up to less
 * than 1 and the track shows through for it. All zero when nothing was priced.
 */
export function phaseShares(group: ModelComparisonGroup): Record<(typeof BAR_PHASES)[number], number> {
  const total = meanCost(group);
  const share = (phase: ModelPhase) => (total > 0 ? (group.phases[phase]?.meanCostUsd ?? 0) / total : 0);
  return { plan: share("plan"), build: share("build"), review: share("review"), fixes: share("fixes") };
}

/** Under this many tasks a group is greyed out: too few to compare on. */
export const FEW_TASKS = 5;

export const isFew = (group: ModelComparisonGroup): boolean => group.tasks < FEW_TASKS;

/** A tier as a sentence names its groups: "most deep tier groups", "most groups without a tier". */
export function tierGroupsPhrase(tier: string | null): string {
  return tier === null ? "groups without a tier" : `${tier} tier groups`;
}

/** A tier as its band is titled. */
export function tierLabel(tier: string | null): string {
  if (tier === null) return "No tier suggested";
  return `${tier.charAt(0).toUpperCase()}${tier.slice(1)} tier`;
}

/** A model as a row names it; null when the usage didn't name one. */
export const modelLabel = (model: string | null): string => model ?? "Unknown model";

/**
 * The planning half of a plan → build pair. A null plan model is either no planning at all or planning whose usage
 * named no model; the group's planning cost tells them apart.
 */
export function planLabel(group: ModelComparisonGroup): string {
  if (group.planModel !== null) return group.planModel;
  return (group.phases.plan?.meanCostUsd ?? 0) > 0 ? "Unknown model" : "No planning";
}

export interface TierBand {
  tier: string | null;
  label: string;
  groups: ModelComparisonGroup[];
  /** More than half the band's groups have too few tasks, so a longer period would say more. */
  mostlyFew: boolean;
}

/**
 * The groups of one grouping in tier bands, keeping the API's order (tier order, most tasks first within a tier), so
 * the table needn't know the tier order itself.
 */
export function tierBands(models: StatsModelComparison, grouping: ModelGrouping): TierBand[] {
  const groups = grouping === "pair" ? models.byPlanAndBuild : models.byBuild;
  const bands: TierBand[] = [];
  for (const group of groups) {
    let band = bands.find((b) => b.tier === group.tier);
    if (!band) {
      band = { tier: group.tier, label: tierLabel(group.tier), groups: [], mostlyFew: false };
      bands.push(band);
    }
    band.groups.push(group);
  }
  for (const band of bands) band.mostlyFew = band.groups.filter(isFew).length > band.groups.length / 2;
  return bands;
}

/** A group's key, unique within a grouping: tier, plan model and build model. */
export const groupKey = (group: ModelComparisonGroup): string =>
  [group.tier ?? "", group.planModel ?? "", group.buildModel ?? ""].join("|");
