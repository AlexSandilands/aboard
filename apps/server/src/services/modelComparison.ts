import {
  AUTOPILOT_FIX_PRS,
  AUTOPILOT_REVIEW_PRS,
  AUTOPILOT_START_PLANNED,
  AUTOPILOT_TASK_SESSIONS,
  MODEL_PHASES,
  normalizeModelName,
  sessionLabel,
  type ModelComparisonGroup,
  type ModelPhase,
  type StartSessionInput,
  type StatsModelComparison,
  type TaskStatus,
} from "@repo/contracts";
import type { StatusStay } from "./activity.ts";

// Finished tasks compared by the model that built them (docs/features/stats.md#model-comparison): which phase of a
// task's life its usage went to, and the groups the stats page compares.

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * The phase a run's usage counts in, by what the run was for (an automation id or a board run's purpose). Null for
 * Orchestrate's task sessions: they carry on the task's work like a session the user started, so they count by the
 * task's status when they began.
 */
export function runPhase(purpose: string): ModelPhase | null {
  switch (purpose) {
    case AUTOPILOT_START_PLANNED:
      return "build";
    case AUTOPILOT_REVIEW_PRS:
    case "review":
      return "review";
    case AUTOPILOT_FIX_PRS:
      return "fixes";
    case AUTOPILOT_TASK_SESSIONS:
      return null;
    default:
      return "other";
  }
}

/**
 * The phase a session or thread counts in, by the task's status when it was linked. Done counts as review: a session
 * linked after the task finished is looking back at the work.
 */
export function statusPhase(status: TaskStatus): ModelPhase {
  switch (status) {
    case "backlog":
    case "planned":
      return "plan";
    case "in_progress":
      return "build";
    case "review":
    case "done":
      return "review";
  }
}

/** Where a task was at `at`, from its stays (activity.ts `statusStays`). A move at that very instant has happened. */
export function statusAt(stays: readonly StatusStay[], at: string): TaskStatus {
  return stayAt(stays, at).stay.status;
}

function stayAt(stays: readonly StatusStay[], at: string): { stay: StatusStay; next: StatusStay | null } {
  const when = Date.parse(at);
  const found = stays.findIndex((stay) => stay.until === null || when < Date.parse(stay.until));
  const i = found === -1 ? stays.length - 1 : found;
  return { stay: stays[i]!, next: stays[i + 1] ?? null };
}

/**
 * How soon after a session is linked the task must go In Progress for the session to count as building it. An agent
 * links itself when it picks a task up and moves it a moment later, and the hand-off menu links the session it starts
 * before the agent in it moves the task; a planning session leaves the task where it is.
 */
export const PICKUP_MS = 15 * 60_000;

/**
 * The phase of a session or thread that began at `at` with `label`, by the task's status then: In Progress is building,
 * Review or Done review. Backlog or Planned is what the label says (the hand-off menu links an "Implementing #12"
 * session before its agent moves the task), else building when the task went In Progress within `PICKUP_MS` (the
 * session picked it up), else planning. A fix session ("Fixing the PR of #12") is fixes whenever it began.
 */
export function linkPhase(stays: readonly StatusStay[], at: string, label?: string | null): ModelPhase {
  const named = labelPhase(label);
  if (named === "fixes") return named;
  const { stay, next } = stayAt(stays, at);
  const phase = statusPhase(stay.status);
  if (phase !== "plan") return phase;
  if (named) return named;
  return next?.status === "in_progress" && Date.parse(next.since) - Date.parse(at) <= PICKUP_MS ? "build" : "plan";
}

/** What each kind of session the board starts is for, by the mode its label is made from (`sessionLabel`). */
const MODE_PHASES: Record<StartSessionInput["mode"], ModelPhase> = {
  plan: "plan",
  work: "build",
  orchestrate: "build",
  fix: "fixes",
  followup: "review",
};

/**
 * The phase a session's label names, when it is one the board and its prompts give ("Planning #12", "Implementing #12",
 * "Fixing the PR of #12"); null for any other label.
 */
export function labelPhase(label: string | null | undefined): ModelPhase | null {
  if (!label) return null;
  for (const [mode, phase] of Object.entries(MODE_PHASES)) {
    if (label.startsWith(sessionLabel(mode as StartSessionInput["mode"], ""))) return phase;
  }
  return null;
}

/** A model name as the comparison groups it (`Anthropic/Claude-Opus-5-5[1m]` → `claude-opus-5-5`); null for none. */
export function modelKey(model: string | null | undefined): string | null {
  const key = model ? normalizeModelName(model) : "";
  return key || null;
}

/**
 * The model an Autopilot run recorded, when it names one. A bare family or setting (`opus`, `inherit`, `default`)
 * says nothing about which generation ran, so the task's usage decides instead.
 */
export function recordedModel(model: string | null | undefined): string | null {
  const key = modelKey(model);
  return key && /\d/.test(key) ? key : null;
}

/** One stretch of a task's usage: a stored row, in the phase it counts in. */
export interface PhaseSpend {
  phase: ModelPhase;
  model: string | null;
  /** Null when the model has no price: it shows a phase happened but adds nothing to the cost. */
  costUsd: number | null;
  tokens: number;
}

/** What the comparison knows about one finished task. */
export interface ComparedTask {
  tier: string | null;
  /** The model its Start planned run recorded, when it named one (`recordedModel`). */
  recordedBuildModel: string | null;
  /** Whether a Start planned run worked on it, which makes a build phase even with no usage read. */
  builtByAutopilot: boolean;
  spend: readonly PhaseSpend[];
  inProgressToDoneMs: number | null;
  reviewRounds: number;
  seriousFindings: number;
  sentBack: boolean;
  fixAttempts: number;
}

/** The model that spent the most in some usage: by cost, then by tokens for unpriced models, then by name. */
function topModel(spend: readonly PhaseSpend[]): string | null {
  const byModel = new Map<string | null, { cost: number; tokens: number }>();
  for (const s of spend) {
    const m = byModel.get(s.model) ?? { cost: 0, tokens: 0 };
    m.cost += s.costUsd ?? 0;
    m.tokens += s.tokens;
    byModel.set(s.model, m);
  }
  const ranked = [...byModel].sort(
    ([a, x], [b, y]) => y.cost - x.cost || y.tokens - x.tokens || (a ?? "￿").localeCompare(b ?? "￿"),
  );
  return ranked[0]?.[0] ?? null;
}

interface Placed extends ComparedTask {
  planModel: string | null;
  buildModel: string | null;
}

const TIER_ORDER = ["light", "standard", "deep"];
const tierRank = (tier: string | null): number => {
  const i = tier === null ? -1 : TIER_ORDER.indexOf(tier);
  return i !== -1 ? i : tier === null ? TIER_ORDER.length + 1 : TIER_ORDER.length;
};
const byName = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : a.localeCompare(b);

function group(
  members: readonly Placed[],
  tier: string | null,
  planModel: string | null,
  buildModel: string | null,
): ModelComparisonGroup {
  const n = members.length;
  const phases = Object.fromEntries(
    MODEL_PHASES.map((phase) => {
      const byModel = new Map<string | null, number>();
      for (const t of members) {
        for (const s of t.spend) {
          if (s.phase === phase && s.costUsd) byModel.set(s.model, (byModel.get(s.model) ?? 0) + s.costUsd);
        }
      }
      const total = [...byModel.values()].reduce((a, b) => a + b, 0);
      const models = [...byModel]
        .map(([model, cost]) => ({ model, share: cost / total }))
        .sort((a, b) => b.share - a.share || byName(a.model, b.model));
      return [phase, { meanCostUsd: total / n, models }];
    }),
  ) as ModelComparisonGroup["phases"];
  const costs = members.flatMap((t) => {
    const priced = t.spend.filter((s) => s.costUsd !== null);
    return priced.length ? [priced.reduce((a, s) => a + s.costUsd!, 0)] : [];
  });
  return {
    tier,
    planModel,
    buildModel,
    tasks: n,
    medianCostUsd: median(costs),
    phases,
    inProgressToDoneMs: median(members.flatMap((t) => (t.inProgressToDoneMs === null ? [] : [t.inProgressToDoneMs]))),
    reviewRoundsPerTask: mean(members.map((t) => t.reviewRounds)),
    seriousFindingsPerTask: mean(members.map((t) => t.seriousFindings)),
    sentBackShare: members.filter((t) => t.sentBack).length / n,
    fixAttemptsPerTask: mean(members.map((t) => t.fixAttempts)),
  };
}

function groupBy(tasks: readonly Placed[], withPlan: boolean): ModelComparisonGroup[] {
  const groups = new Map<
    string,
    { tier: string | null; plan: string | null; build: string | null; members: Placed[] }
  >();
  for (const t of tasks) {
    const plan = withPlan ? t.planModel : null;
    const key = JSON.stringify([t.tier, plan, t.buildModel]);
    const g = groups.get(key) ?? { tier: t.tier, plan, build: t.buildModel, members: [] };
    g.members.push(t);
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => group(g.members, g.tier, g.plan, g.build))
    .sort(
      (a, b) =>
        tierRank(a.tier) - tierRank(b.tier) ||
        byName(a.tier, b.tier) ||
        b.tasks - a.tasks ||
        byName(a.buildModel, b.buildModel) ||
        byName(a.planModel, b.planModel),
    );
}

/**
 * Groups finished tasks by suggested tier and build model, and by tier, plan model and build model. The build model is
 * the one the Start planned run recorded, else the one that spent most in the build phase; the plan model the one that
 * spent most in planning. A task with no build phase can't say what built it, so it is only counted in `skipped`.
 */
export function compareModels(tasks: readonly ComparedTask[]): StatsModelComparison {
  const placed: Placed[] = [];
  let skipped = 0;
  for (const t of tasks) {
    const build = t.spend.filter((s) => s.phase === "build");
    if (!t.builtByAutopilot && build.length === 0) {
      skipped += 1;
      continue;
    }
    const plan = t.spend.filter((s) => s.phase === "plan");
    placed.push({
      ...t,
      buildModel: t.recordedBuildModel ?? topModel(build),
      planModel: plan.length ? topModel(plan) : null,
    });
  }
  return { byBuild: groupBy(placed, false), byPlanAndBuild: groupBy(placed, true), skipped };
}
