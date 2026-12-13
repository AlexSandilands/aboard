import {
  AUTOPILOT_ACTIVE_STATUSES,
  AUTOPILOT_FIX_PRS,
  AUTOPILOT_REVIEW_PRS,
  automationTitleOf,
  canRetryRun,
  CONFLICT_REVIEWS_USED_UP,
  FIX_GAVE_UP_KEY_PREFIX,
  REVIEW_ROUNDS_USED_UP,
  clockTime,
  DEFERRAL_TEXT,
  RateLimitDeferralOutput,
  isRetried,
  PrReviewRunOutput,
  ProviderId,
  reviewerLabel,
  ReviewHandoffOutput,
  ScheduledAgentRunOutput,
  type AutopilotActiveRun,
  type AutopilotAutoPause,
  type AutopilotAutomation,
  type AutopilotConfig,
  type AutopilotField,
  type AutopilotMode,
  type AutopilotOnMode,
  type AutopilotRun,
  type AutopilotScopeEntry,
  type AutopilotStatus,
} from "@repo/contracts";
import { pausedForRun } from "./health.logic";

// ── Lane pill and epic button ────────────────────────────────────────────

/** Off: nothing is on for the scope. Idle: on, nothing running. Active: a run is going. Paused: on, but Pause all is set. */
export type PillState = "off" | "idle" | "active" | "paused";

/** Runs in flight in a project. Runs already going finish under Pause all, so they still count. */
export function projectActiveRuns(status: AutopilotStatus | undefined, projectId: string): AutopilotActiveRun[] {
  return status?.active.filter((run) => run.projectId === projectId) ?? [];
}

/** A run in flight on the task, for its card badge. */
export function taskActiveRun(status: AutopilotStatus | undefined, taskId: string): AutopilotActiveRun | undefined {
  return status?.active.find((run) => run.taskId === taskId);
}

/** Runs in flight on tasks of an epic. They still count under Pause all, as runs already going finish. */
export function epicActiveRuns(status: AutopilotStatus | undefined, epicId: string): AutopilotActiveRun[] {
  return status?.active.filter((run) => run.epicId === epicId) ?? [];
}

type ScopeEntries = ReadonlyArray<Pick<AutopilotScopeEntry, "enabled">> | null | undefined;

function scopeState(activeRuns: number, paused: boolean | undefined, scope: ScopeEntries): PillState {
  if (activeRuns > 0) return "active";
  if (!scope?.some((entry) => entry.enabled)) return "off";
  return paused ? "paused" : "idle";
}

/**
 * The lane pill's look. `scope` is the project's entries (null until they load: shown as off, since nothing is
 * known to be on).
 */
export function pillState(status: AutopilotStatus | undefined, projectId: string, scope: ScopeEntries): PillState {
  return scopeState(projectActiveRuns(status, projectId).length, status?.paused, scope);
}

/**
 * The epic button's look, the same states as the pill's. `scope` is the epic's entries, which resolve through its
 * project and the board, so an epic that inherits an automation from the project counts as on.
 */
export function epicPillState(status: AutopilotStatus | undefined, epicId: string, scope: ScopeEntries): PillState {
  return scopeState(epicActiveRuns(status, epicId).length, status?.paused, scope);
}

/** The pill's (or epic button's) tooltip. */
export function pillTooltip(state: PillState, activeRuns: number, subject: "project" | "epic" = "project"): string {
  switch (state) {
    case "active":
      return activeRuns === 1 ? "Autopilot is working on 1 run" : `Autopilot is working on ${activeRuns} runs`;
    case "idle":
      return `Autopilot is on for this ${subject}`;
    case "paused":
      return `Autopilot is on for this ${subject}, but paused`;
    case "off":
      return `Autopilot is off for this ${subject}`;
  }
}

// ── Switches ─────────────────────────────────────────────────────────────

export const AUTOPILOT_MODES: ReadonlyArray<{ value: AutopilotMode; label: string }> = [
  { value: "inherit", label: "Inherit" },
  { value: "off", label: "Off" },
  { value: "preview", label: "Preview" },
  { value: "on", label: "On" },
];

/**
 * The board is the top scope, so Inherit there only falls back to the built-in default, which is Off: its switch
 * offers Off, Preview and On alone.
 */
export const BOARD_MODES = AUTOPILOT_MODES.filter((mode) => mode.value !== "inherit");

/**
 * The mode a switch turns an automation back on in: the last on-mode its scope had, else Preview for one that has
 * never made a real run (so it is tried first), else On.
 */
export const restoreMode = (entry: Pick<AutopilotScopeEntry, "lastOnMode">, hasRun: boolean): AutopilotOnMode =>
  entry.lastOnMode ?? (hasRun ? "on" : "preview");

/** What Preview means, for a Mode row; a custom automation with a check script says the script still runs. */
export function modeDescription(
  mode: "off" | "preview" | "on",
  automation: Pick<AutopilotAutomation, "needsAgent">,
  hasCheckScript: boolean,
): string {
  if (mode === "off") return "Nothing runs. Its settings are kept.";
  if (mode === "on") {
    return automation.needsAgent
      ? "Runs for real and counts toward your limits."
      : "Runs for real. It starts no agent, so agent limits don't apply.";
  }
  return hasCheckScript
    ? "Records what it would do; its check script still runs for real."
    : "Records what it would do, as runs marked Preview, and does none of it.";
}

/** "Would have run 3 times this week." for the Preview hint. */
export function previewHint(count: number): string {
  if (count === 0) return "Nothing for it to do yet this week. Its Preview runs show up here as they come.";
  return `Would have run ${count === 1 ? "once" : `${count} times`} this week. Did those look right?`;
}

/** The board switch's choice for a stored mode: no row (inherit) reads as Off. */
export const boardSwitchValue = (mode: AutopilotMode): AutopilotMode => (mode === "inherit" ? "off" : mode);

/**
 * The mode to save for a board switch choice. Off is saved as inherit, which drops the board's row unless it still
 * holds config, since both resolve to Off.
 */
export const boardModeToSave = (mode: AutopilotMode): AutopilotMode => (mode === "off" ? "inherit" : mode);

// ── Config forms ─────────────────────────────────────────────────────────

/**
 * The automations a scope's popover lists: one with no switch (Recurring tasks) isn't there, and an epic's also leaves
 * out those that don't apply to epics.
 */
export function scopeAutomations<T extends { epicScope: boolean; alwaysOn?: boolean }>(
  automations: ReadonlyArray<T>,
  forEpic: boolean,
): T[] {
  return automations.filter((a) => !a.alwaysOn && (!forEpic || a.epicScope));
}

/** Whether an epic has anything to switch: its button and popover are pointless when no automation applies to epics. */
export const hasEpicAutomations = (automations: ReadonlyArray<{ epicScope: boolean; alwaysOn?: boolean }>): boolean =>
  automations.some((a) => a.epicScope && !a.alwaysOn);

/** The entry for an automation, or an inherit-everything stand-in while the scope loads. */
export function entryFor(
  entries: ReadonlyArray<AutopilotScopeEntry> | undefined,
  automation: AutopilotAutomation,
): AutopilotScopeEntry {
  return (
    entries?.find((entry) => entry.automation === automation.key) ?? {
      automation: automation.key,
      mode: "inherit",
      config: {},
      lastOnMode: null,
      enabled: false,
      preview: false,
      source: "default",
      effectiveConfig: automation.defaults,
    }
  );
}

/** This scope's config with one key set, or cleared (`undefined`) so it inherits again. The server replaces the whole config. */
export function withConfigValue(own: AutopilotConfig, key: string, value: unknown): AutopilotConfig {
  const next = { ...own };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

/** What a number field's text means: a number in range, `undefined` for empty (inherit), or null when it isn't valid. */
export function parseNumberField(
  text: string,
  field: Pick<Extract<AutopilotField, { kind: "number" }>, "min" | "max">,
): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  if (field.min !== undefined && value < field.min) return null;
  if (field.max !== undefined && value > field.max) return null;
  return value;
}

/**
 * A number field's value one step up (1) or down (-1) from what its input shows, kept in range: from the typed number
 * when it is one, else the saved value, else the bottom of the range. Null when it can't move (already at the limit).
 */
export function stepNumberField(
  text: string,
  value: unknown,
  field: Pick<Extract<AutopilotField, { kind: "number" }>, "min" | "max" | "step">,
  direction: 1 | -1,
): number | null {
  const typed = text.trim() === "" ? Number.NaN : Number(text);
  const from = Number.isFinite(typed) ? typed : typeof value === "number" ? value : (field.min ?? 0);
  const step = field.step ?? 1;
  // Rounded to the step's decimals, so 0.1 + 0.2 shows as 0.3.
  const decimals = (String(step).split(".")[1] ?? "").length;
  let next = Number((from + direction * step).toFixed(decimals));
  if (field.min !== undefined) next = Math.max(field.min, next);
  if (field.max !== undefined) next = Math.min(field.max, next);
  return next === from ? null : next;
}

/** Whether `text` is a complete 24-hour "HH:MM" time, the form a time field and quiet hours save. */
export function isClockTime(text: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(text);
}

/** A field's value as an input shows it. */
export function fieldText(value: unknown): string {
  return typeof value === "number" || typeof value === "string" ? String(value) : "";
}

// ── Engine limits ────────────────────────────────────────────────────────

/**
 * An optional limit's text: a number within `min`..`max` (whole numbers only when `integer`), `null` for empty (no
 * limit), or `undefined` when it isn't valid.
 */
export function parseLimit(
  text: string,
  { min, max, integer }: { min: number; max: number; integer: boolean },
): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < min || value > max) return undefined;
  if (integer && !Number.isInteger(value)) return undefined;
  return value;
}

// ── Runs ─────────────────────────────────────────────────────────────────

type BadgeVariant = "info" | "warning" | "error" | "success" | "outline";

export function runStatusLabel(
  run: Pick<AutopilotRun, "status" | "dryRun"> & {
    dedupeKey?: string;
    deferred?: AutopilotRun["deferred"];
    output?: AutopilotRun["output"];
  },
): string {
  // A retried run's work went back to the engine; what it did itself is still the status below.
  if (run.dedupeKey && isRetried(run.dedupeKey)) return run.status === "failed" ? "Failed, retried" : "Retried";
  // It stopped short so its work is done again later, which a plain "Skipped" would hide.
  if (run.status === "skipped" && run.deferred) {
    const label = `Deferred: ${DEFERRAL_TEXT[run.deferred]}`;
    const waiting = run.deferred === "rate_limited" ? RateLimitDeferralOutput.safeParse(run.output) : null;
    return waiting?.success ? `${label} until ${clockTime(waiting.data.retryAt)}` : label;
  }
  switch (run.status) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "succeeded":
      return "Done";
    case "failed":
      return "Failed";
    case "skipped":
      return run.dryRun ? "Preview" : "Skipped";
  }
}

export function runStatusVariant(
  status: AutopilotRun["status"],
  deferred: AutopilotRun["deferred"] = null,
): BadgeVariant {
  if (status === "skipped" && deferred) return "warning";
  switch (status) {
    case "queued":
    case "running":
      return "info";
    case "succeeded":
      return "success";
    case "failed":
      return "error";
    case "skipped":
      return "outline";
  }
}

/** "$0.42", "$0.004" for sub-cent costs, or null when the run has none. */
export function formatCost(costUsd: number | null): string | null {
  if (costUsd === null) return null;
  if (costUsd > 0 && costUsd < 0.01) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

/** What an automation is called, never its raw key: retired and removed ones get a plain name too. */
export function automationTitle(
  automations: ReadonlyArray<Pick<AutopilotAutomation, "key" | "title">>,
  key: string,
): string {
  return automationTitleOf(automations, key);
}

/**
 * The runs of one scheduled agent (task-less, so never in a task's panel), newest first, as many as `limit`. A run that
 * left no answer still counts: its failure or its bad answer is part of the story.
 */
export function scheduledAgentRuns(
  runs: ReadonlyArray<AutopilotRun> | undefined,
  automationKey: string,
  limit: number,
): AutopilotRun[] {
  return (runs ?? []).filter((r) => r.automation === automationKey && !r.dryRun && r.taskId === null).slice(0, limit);
}

/** The summary and handover a scheduled agent run left, or null when it left none. */
export function scheduledAnswerOf(run: Pick<AutopilotRun, "output">): ScheduledAgentRunOutput | null {
  const parsed = ScheduledAgentRunOutput.safeParse(run.output);
  return parsed.success ? parsed.data : null;
}

/**
 * The run whose flag the Dismiss button lifts: the newest flagged run that wasn't dismissed, shown only while the task
 * still carries an Autopilot attention reason (a status change or a later success clears the flag by itself, and
 * leaves a flagged run behind that must not offer a Dismiss). `runs` is newest first.
 */
export function dismissableRun<T extends Pick<AutopilotRun, "needsAttention" | "dismissedAt" | "dryRun">>(
  runs: readonly T[],
  attention: ReadonlyArray<{ kind: string }>,
): T | null {
  if (!attention.some((a) => a.kind === "autopilot")) return null;
  return runs.find((r) => r.needsAttention && r.dismissedAt === null && !r.dryRun) ?? null;
}

/**
 * The flagged run (`dismissableRun`) when its flag can also offer Retry: on the same terms as its row in the run list,
 * so not once a later run superseded it, while its automation is paused in the project, or while it is deferred (its
 * work comes round again by itself). `runs` is newest first.
 */
export function flagRetryRun(
  runs: readonly AutopilotRun[],
  attention: ReadonlyArray<{ kind: string }>,
  autoPaused: readonly AutopilotAutoPause[] | undefined,
): AutopilotRun | null {
  const run = dismissableRun(runs, attention);
  if (!run || run.deferred !== null || pausedForRun(autoPaused, run) || !canRetryRun(run, runs)) return null;
  return run;
}

/** What Retry does for the run's automation, as the button's tooltip. */
export function retryTitle(run: Pick<AutopilotRun, "automation" | "dedupeKey" | "output">): string {
  // Only the runs that stopped for a limit grant one more; Review PRs' other skips and failures are just tried again.
  if (run.automation === AUTOPILOT_REVIEW_PRS && run.output?.[REVIEW_ROUNDS_USED_UP] === true) {
    return "Allow one more review round";
  }
  if (run.automation === AUTOPILOT_REVIEW_PRS && run.output?.[CONFLICT_REVIEWS_USED_UP] === true) {
    return "Allow one more conflict resolution review";
  }
  if (run.automation === AUTOPILOT_FIX_PRS && run.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX)) {
    return "Give Fix PRs a fresh set of attempts on this PR";
  }
  return "Let Autopilot try this again on its next pass";
}

/**
 * The run the collapsed Autopilot header shows and whether it is flagged. Flagged means the run the open section
 * offers a Dismiss for (`dismissableRun`), so the "Needs attention" pill is only ever shown with the header icon and a
 * Dismiss behind it; otherwise it is the newest run, by its status. `runs` is newest first.
 */
export function summaryRun<T extends Pick<AutopilotRun, "needsAttention" | "dismissedAt" | "dryRun">>(
  runs: readonly T[],
  attention: ReadonlyArray<{ kind: string }>,
): { run: T | undefined; flagged: boolean } {
  const flag = dismissableRun(runs, attention);
  return flag ? { run: flag, flagged: true } : { run: runs[0], flagged: false };
}

/** How many runs the task panel's run list shows before "Show N older". */
const RUN_LIST_CAP = 3;

/**
 * The runs the task panel's run list shows, newest first. Folded, only the runs that need you show: queued and
 * running ones, and the one behind the Needs attention flag (`dismissableRun`). Open, the latest `cap` show, plus
 * those same runs when they are older; `expanded` shows them all. `hiddenCount` is how many are left out, and
 * `olderCount` how many the cap alone leaves out, so the list knows whether "Show fewer" would change anything.
 */
export function visibleRuns<T extends Pick<AutopilotRun, "status" | "needsAttention" | "dismissedAt" | "dryRun">>(
  runs: readonly T[],
  attention: ReadonlyArray<{ kind: string }>,
  { folded, expanded, cap = RUN_LIST_CAP }: { folded: boolean; expanded: boolean; cap?: number },
): { shown: T[]; hiddenCount: number; olderCount: number } {
  const flag = dismissableRun(runs, attention);
  const needsYou = (run: T) => run === flag || AUTOPILOT_ACTIVE_STATUSES.includes(run.status);
  const capped = runs.filter((run, index) => index < cap || needsYou(run));
  const olderCount = runs.length - capped.length;
  const shown = folded ? runs.filter(needsYou) : expanded ? [...runs] : capped;
  return { shown, hiddenCount: runs.length - shown.length, olderCount };
}

/** The Autopilot section's collapsed summary. */
export function runsSummary(runs: ReadonlyArray<Pick<AutopilotRun, "status" | "needsAttention">>): string {
  if (runs.length === 0) return "No runs";
  const active = runs.filter((r) => r.status === "queued" || r.status === "running").length;
  const flagged = runs.filter((r) => r.needsAttention).length;
  const parts = [`${runs.length} run${runs.length === 1 ? "" : "s"}`];
  if (active) parts.push(`${active} running`);
  if (flagged) parts.push(`${flagged} need${flagged === 1 ? "s" : ""} attention`);
  return parts.join(" · ");
}

/** Who a Review PRs run is: one reviewer (its provider and "Claude Code · opus"), or the hand-off of several. */
export type RunReviewer =
  | { kind: "reviewer"; provider: ProviderId | null; label: string }
  | { kind: "handoff"; reviewers: number; finished: number };

/**
 * The reviewer a Review PRs run names on its row: the one its review records, else the model the run recorded (a run
 * still going, or one that failed before reviewing). Null for other automations and runs that recorded neither.
 */
export function runReviewer(run: Pick<AutopilotRun, "automation" | "output" | "model">): RunReviewer | null {
  if (run.automation !== AUTOPILOT_REVIEW_PRS) return null;
  const handoff = ReviewHandoffOutput.safeParse(run.output);
  if (handoff.success) {
    const { reviewers, finished } = handoff.data;
    return { kind: "handoff", reviewers, finished: finished ?? reviewers };
  }
  const review = PrReviewRunOutput.safeParse(run.output);
  const who = review.success && review.data.reviewer ? review.data.reviewer : run.model;
  const label = reviewerLabel(who);
  if (!who || !label) return null;
  const provider = ProviderId.safeParse(who.provider);
  return { kind: "reviewer", provider: provider.success ? provider.data : null, label };
}
