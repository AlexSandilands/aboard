import { taskLabel } from "../taskNumbers.ts";
import { z } from "zod";
import { OperationId, OperationNeed, RunModelRecord } from "../operations.ts";
import { T3RuntimeMode } from "../providers/t3Launch.ts";
import { SAIL_FIX_PRS, SAIL_REVIEW_PRS, FIX_GAVE_UP_KEY_PREFIX, parseTaskPrRunKey } from "../reviews/prReview.ts";
import { repoPrKeyPrefixOf } from "../reviews/repoPrReview.ts";
import { isLegacySailSessionName } from "../legacyNames.ts";
import { isStalledPr } from "../reviews/prThreads.ts";
import { RETRIED_PREFIX, isRetried, unretiredKey } from "./runKeys.ts";
import type { TaskSummary } from "../schemas.ts";
import { WorkWait } from "../fleet/workPlace.ts";
import { ModelTokenUsage } from "../usage.ts";

// Sail: a rule engine in the server that runs a catalogue of automations (docs/decisions/0008-autopilot-engine.md).

/** The actor on Logbook entries the engine writes and on changes its actions make. */
export const SAIL_ACTOR = "sail";

/** The automation that starts flagged Planned tasks. Shared so hints can name it before it is registered. */
export const SAIL_START_PLANNED = "start_planned";

/**
 * The retired automation that flagged In Progress tasks gone quiet; its runs stay in the history and their attention
 * clears on new activity, so the repo knows its key. It is now the `task_quiet` and `thread_waited` notifications.
 */
export const SAIL_UNSTICK = "unstick";

/** The retired automation that told the user a task's last blocker finished; now the `task_unblocked` notification. */
export const SAIL_UNBLOCK_DEPENDENTS = "unblock_dependents";

/** The scheduled agent that sees a project's work through: unsticks it, merges what's ready. The UI shows its handovers. */
export const SAIL_ORCHESTRATE = "orchestrate";

/**
 * Orchestrate's part that starts a new agent session on a task when its run asks (start_task_session): one run per
 * request, on Orchestrate's switch and settings (docs/features/sail.md#task-sessions).
 */
export const SAIL_TASK_SESSIONS = "task_sessions";

/** The automation that archives tasks and epics that have been Done a while. */
export const SAIL_AUTO_ARCHIVE = "auto_archive";

/** The weekly agent that audits how agents did and suggests rewrites of the prompts and skills they run with. */
export const SAIL_IMPROVE = "improve_automations";

/** How an Unstick note and run summary open for a task gone quiet; board_logbook tells the two kinds apart by it. */
export const UNSTICK_STALE_PREFIX = "Stale: no activity for";
/** How they open for a task whose thread waits on the user. */
export const UNSTICK_WAITING_PREFIX = "Thread waiting for input for";

/** What a run failed by the board restarting says first, so reports can tell it from a failure of the run's own. */
export const BOARD_RESTARTED_ERROR = "The board restarted";

/**
 * An automation's switch at one scope. `inherit` defers to the next scope up; nothing set anywhere is off. `preview`
 * is on, but every run is a dry run: it records what it would do and does none of it (a custom automation's check
 * script still runs for real, to find what it would act on).
 */
export const SailMode = z.enum(["inherit", "on", "preview", "off"]);
export type SailMode = z.infer<typeof SailMode>;

/** The modes that switch an automation on: what a scope remembers so its switch can restore it after Off. */
export const SailOnMode = z.enum(["on", "preview"]);
export type SailOnMode = z.infer<typeof SailOnMode>;

export const isOnMode = (mode: SailMode): mode is SailOnMode => mode === "on" || mode === "preview";

/** How far back an automation's Preview hint counts its "would …" runs. */
export const PREVIEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Most specific last. An epic's setting applies to the tasks in it. */
export const SailScopeKind = z.enum(["board", "project", "epic"]);
export type SailScopeKind = z.infer<typeof SailScopeKind>;

export const SailRunStatus = z.enum(["queued", "running", "succeeded", "failed", "skipped"]);
export type SailRunStatus = z.infer<typeof SailRunStatus>;

/** Statuses of a run that hasn't finished. */
export const SAIL_ACTIVE_STATUSES: ReadonlyArray<SailRunStatus> = ["queued", "running"];

const SailConfig = z.record(z.string(), z.unknown());
export type SailConfig = z.infer<typeof SailConfig>;

/** One automation's mode and config at one scope. `scopeId` is null for the board. */
export const SailSetting = z.object({
  scopeKind: SailScopeKind,
  scopeId: z.string().nullable(),
  automation: z.string(),
  mode: SailMode,
  /** Only the keys set at this scope; the others inherit. */
  config: SailConfig,
  /** The last on-mode this scope was set to, kept through Off; null when it never was on. */
  lastOnMode: SailOnMode.nullable().default(null),
  /** When this scope last left that mode; null while it is in it, and when it never was on. */
  lastOnAt: z.string().nullable().default(null),
  updatedAt: z.string(),
});
export type SailSetting = z.infer<typeof SailSetting>;

export const UpdateSailSettingInput = z.object({
  mode: SailMode.optional(),
  /** Replaces this scope's config; keys left out inherit. */
  config: SailConfig.optional(),
});
export type UpdateSailSettingInput = z.infer<typeof UpdateSailSettingInput>;

/** Where an effective mode came from: a scope that set it, or the default (off). */
export const SailModeSource = z.enum(["board", "project", "epic", "default"]);
export type SailModeSource = z.infer<typeof SailModeSource>;

export interface ResolvedSail {
  /** On or in Preview: the automation's check runs. */
  enabled: boolean;
  /** Enabled in Preview: its runs are dry runs. */
  preview: boolean;
  source: SailModeSource;
  /** Config keys merged board first, most specific scope last. Not yet merged over the automation's defaults. */
  config: SailConfig;
}

/**
 * The effective mode and config of one automation, given its settings from least to most specific scope (board,
 * project, then the task's epic). The most specific scope that isn't `inherit` wins; with none, it's off. Preview
 * counts as enabled, with `preview` set, so the engine records its runs as dry runs. Config keys
 * merge in the same order whatever the modes, so a project can tune an automation that is switched on for the whole
 * board.
 */
export function resolveSail(
  chain: ReadonlyArray<Pick<SailSetting, "scopeKind" | "mode" | "config"> | null | undefined>,
): ResolvedSail {
  let enabled = false;
  let preview = false;
  let source: SailModeSource = "default";
  const config: SailConfig = {};
  for (const setting of chain) {
    if (!setting) continue;
    Object.assign(config, setting.config);
    if (setting.mode !== "inherit") {
      enabled = isOnMode(setting.mode);
      preview = setting.mode === "preview";
      source = setting.scopeKind;
    }
  }
  return { enabled, preview, source, config };
}

const SAIL_LABELLED_PREFIX = "Sail · ";
const SAIL_TASK_MARKER = " · Sail: ";
const SAIL_UNLABELLED_NAME = "Sail session";
const SAIL_TITLE_MAX = 60;
// The shape `sailSessionName` gives a run on a task, with or without a label.
const SAIL_TASK_NAME = /^#\d+ .* · Sail(: .+)?$/s;

/** A task title cut to about 60 characters, ending in "…" when it was cut, so the automation behind it survives. */
const shortTaskTitle = (title: string): string => {
  // By code point, so the cut never leaves half of an emoji.
  const chars = Array.from(title.trim());
  return chars.length <= SAIL_TITLE_MAX
    ? chars.join("")
    : `${chars
        .slice(0, SAIL_TITLE_MAX - 1)
        .join("")
        .trimEnd()}…`;
};

/**
 * What a Sail session is called. A run on a task: "#7 Add a cart · Sail: Fix PRs · PR #9", the task first
 * like a thread started by hand. A run without one: the run's label behind "Sail · ", or just "Sail session".
 */
export const sailSessionName = (label: string | undefined, task?: { number: number; title: string } | null): string => {
  const what = label?.trim();
  if (!task) return what ? `${SAIL_LABELLED_PREFIX}${what}` : SAIL_UNLABELLED_NAME;
  const head = `${taskLabel(task)} ${shortTaskTitle(task.title)}`;
  return what ? `${head}${SAIL_TASK_MARKER}${what}` : `${head} · Sail`;
};

/** Whether a name is one `sailSessionName` made (now or before it put the task first): how the panel tells a session Sail is still running. */
export const isSailSessionName = (name: string | null | undefined): boolean =>
  !!name &&
  (name === SAIL_UNLABELLED_NAME ||
    name.startsWith(SAIL_LABELLED_PREFIX) ||
    SAIL_TASK_NAME.test(name) ||
    isLegacySailSessionName(name));

/** What a resolved switch reads as: Off, Preview or On. */
export const resolvedModeLabel = (resolved: Pick<ResolvedSail, "enabled" | "preview">): string =>
  !resolved.enabled ? "Off" : resolved.preview ? "Preview" : "On";

/** "Inherit (On from board)": how the UI labels an inherit switch. */
export function describeInherited(resolved: Pick<ResolvedSail, "enabled" | "source"> & { preview?: boolean }): string {
  const state = resolvedModeLabel({ enabled: resolved.enabled, preview: resolved.preview ?? false });
  return resolved.source === "default" ? `Inherit (${state} by default)` : `Inherit (${state} from ${resolved.source})`;
}

// ── Automation catalogue ─────────────────────────────────────────────────

/**
 * How far into an automation's detail a field sits: essential ones show with it, advanced ones under its closed
 * Advanced section. Unset is advanced, so a new field stays out of the way until someone decides it is essential.
 */
export const SailFieldTier = z.enum(["essential", "advanced"]);
export type SailFieldTier = z.infer<typeof SailFieldTier>;

const FieldBase = {
  key: z.string(),
  label: z.string(),
  /** One short line under the label (docs/reference/style.md: one description line per settings row). */
  help: z.string().optional(),
  /** The detail that doesn't fit that line, behind an info button beside the label. */
  info: z.string().optional(),
  /** Drawn in that field's row, its control beside that one's, rather than as a row of its own. */
  inRowOf: z.string().optional(),
  /** Set per project in Where it runs: the automation's settings draw no row for it. */
  inWhereTable: z.boolean().optional(),
  tier: SailFieldTier.optional(),
};

/** One config field of an automation, described so the UI can render its form without knowing the automation. */
export const SailField = z.discriminatedUnion("kind", [
  z.object({ ...FieldBase, kind: z.literal("boolean") }),
  z.object({
    ...FieldBase,
    kind: z.literal("number"),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    /** Shown after the input, e.g. "days" or "USD". */
    unit: z.string().optional(),
  }),
  z.object({
    ...FieldBase,
    kind: z.literal("text"),
    placeholder: z.string().optional(),
    /** Several lines of text (instructions), edited in a text area. */
    multiline: z.boolean().optional(),
  }),
  z.object({
    ...FieldBase,
    kind: z.literal("select"),
    options: z.array(z.object({ value: z.string(), label: z.string() })),
  }),
  /** A time of day, "HH:MM" on a 24-hour clock in the server's local time. */
  z.object({ ...FieldBase, kind: z.literal("time") }),
  /**
   * Which model a run starts on (a ModelChoice): inherit (the board's setting for the operation, then the task's), a
   * tier, a custom model from Settings → Models, or a model typed for one provider. The UI lists them live, greying
   * out the providers that can't run `operation`.
   */
  z.object({
    ...FieldBase,
    kind: z.literal("model"),
    operation: OperationId.optional(),
    /** What its runs ask beyond the operation's needs (a custom agent's tools or schema), greyed out the same way. */
    needs: z.array(OperationNeed).optional(),
  }),
  /** A skill reference, picked the way the review skill is. */
  z.object({
    ...FieldBase,
    kind: z.literal("skill"),
    /** What the built-in entry is called, when it isn't the review skill (e.g. "Default workflow"). */
    builtinLabel: z.string().optional(),
  }),
  /**
   * Review PRs' reviewers (a PrReviewerSlot list, in order): each a model picked as `model` fields are, for `operation`,
   * with its own rounds. Empty is one reviewer on the automation's Model field (`modelKey`), and the editor shows it so.
   */
  z.object({
    ...FieldBase,
    kind: z.literal("reviewers"),
    operation: OperationId,
    /** The field holding the automation's Model, which an empty list runs on. */
    modelKey: z.string(),
    /** The field holding the automation's rounds, which a reviewer without its own takes. */
    roundsKey: z.string(),
    /** The field holding how many reviewers review every task PR, from the top. */
    countKey: z.string(),
    /** The most reviewers the list holds. */
    max: z.number().int().positive(),
  }),
]);
export type SailField = z.infer<typeof SailField>;

/** A field's tier; unset is advanced. */
export const fieldTier = (field: Pick<SailField, "tier">): SailFieldTier => field.tier ?? "advanced";

/** An automation's fields split by tier, each in the order the automation lists them. */
export function splitFieldsByTier<F extends Pick<SailField, "tier">>(
  fields: readonly F[],
): { essential: F[]; advanced: F[] } {
  return {
    essential: fields.filter((f) => fieldTier(f) === "essential"),
    advanced: fields.filter((f) => fieldTier(f) === "advanced"),
  };
}

/**
 * Where an automation is listed in Settings → Automations: shipping work, pull requests, upkeep of the board, or the
 * user's own (custom automations, and anything that doesn't say).
 */
export const AutomationGroup = z.enum(["ship", "prs", "upkeep", "yours"]);
export type AutomationGroup = z.infer<typeof AutomationGroup>;

/** The list's headings, in the order the groups are listed. */
export const AUTOMATION_GROUPS: ReadonlyArray<{ value: AutomationGroup; label: string }> = [
  { value: "ship", label: "Ship work" },
  { value: "prs", label: "Pull requests" },
  { value: "upkeep", label: "Upkeep" },
  { value: "yours", label: "Yours" },
];

export const SailAutomation = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  /** Starts an agent, so it counts against the concurrency and daily caps and waits out quiet hours. */
  needsAgent: z.boolean(),
  /** An epic can switch it on or off for its tasks. False for automations that don't act on tasks in an epic. */
  epicScope: z.boolean(),
  /** It works on a repository, so the project table leaves out the General project, which has none. */
  needsRepo: z.boolean().default(false),
  /** It has no switch: it runs wherever it has work (Recurring tasks, whose rules each have their own). */
  alwaysOn: z.boolean().default(false),
  /** Where the settings page lists it. Defaults to the user's own, as for a custom automation. */
  group: AutomationGroup.default("yours"),
  /** Why it can't be switched on yet ("Won't work until you fill in: Jira tools"), or null. */
  blocked: z.string().nullable().default(null),
  /** Which projects it is on in won't run it for lack of a variable ("Needs `jira_key` in: billing"), or null. */
  needs: z.string().nullable().default(null),
  fields: z.array(SailField),
  /** Every field's value when no scope sets it. */
  defaults: SailConfig,
  /**
   * Whether the user let Improve automations review its runs on each machine and suggest changes to its prompt and
   * skills (off until switched on); null for one it can't learn from: it starts no agent, or it is Improve itself.
   */
  improve: z.boolean().nullable().default(null),
});
export type SailAutomation = z.infer<typeof SailAutomation>;

/** `PUT /api/sail/improve/:automation`: let machines suggest improvements to one automation, or stop. */
export const SetImproveInput = z.object({ improve: z.boolean() });
export type SetImproveInput = z.infer<typeof SetImproveInput>;

/** An automation as seen from one scope: its own setting there and what it resolves to. */
export const SailScopeEntry = z.object({
  automation: z.string(),
  /** The mode set at this scope (inherit when nothing is). */
  mode: SailMode,
  /** The config set at this scope only. */
  config: SailConfig,
  /** The last on-mode set at this scope, kept through Off, so a switch can restore it; null when never on here. */
  lastOnMode: SailOnMode.nullable(),
  /** On or in Preview, from this scope or one above. */
  enabled: z.boolean(),
  /** Enabled in Preview: its runs here are dry runs. */
  preview: z.boolean(),
  source: SailModeSource,
  /** The config the engine would use: defaults, then every scope's keys. */
  effectiveConfig: SailConfig,
});
export type SailScopeEntry = z.infer<typeof SailScopeEntry>;

// ── Engine ───────────────────────────────────────────────────────────────

const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (24-hour)");

/**
 * Where an agent run goes. Auto: a T3 Code thread when T3 is connected, else headless. Terminal is no longer offered
 * (Sail opens no terminal): old settings and migrated boards may still hold it, and it runs headless
 * (readRunnerOptions, effectiveRunner).
 */
export const RunnerChoice = z.enum(["auto", "t3", "headless", "terminal"]);
export type RunnerChoice = z.infer<typeof RunnerChoice>;

/** The runner choices as the settings list them; `short` is for one-line summaries. */
export const RUNNER_CHOICES: ReadonlyArray<{ value: RunnerChoice; label: string; short: string }> = [
  { value: "auto", label: "Auto (T3 Code when connected, else headless)", short: "Auto" },
  { value: "t3", label: "T3 Code only", short: "T3 Code" },
  { value: "headless", label: "Headless only (a CLI in a worktree)", short: "Headless" },
];

/** The runner a stored choice runs as: a stored "terminal" runs headless. */
export const offeredRunner = (runner: RunnerChoice): Exclude<RunnerChoice, "terminal"> =>
  runner === "terminal" ? "headless" : runner;

/** A stored runner as one-line summaries name it ("Headless" for a stored "terminal"). */
export const runnerShort = (runner: unknown): string => {
  const parsed = RunnerChoice.safeParse(runner);
  if (!parsed.success) return String(runner);
  const value = offeredRunner(parsed.data);
  return RUNNER_CHOICES.find((c) => c.value === value)?.short ?? value;
};

/** Where a run went, after "Started #12": "headless", "in T3 Code" or "in a terminal". */
export const ranWhere = (runner: string | null | undefined): string =>
  runner === "headless" ? "headless" : runner === "terminal" ? "in a terminal" : "in T3 Code";

/**
 * What every agent automation runs with unless it overrides it (docs/features/sail.md#agent-defaults). The model
 * isn't here: it comes from Settings → Models → Operations, per kind of run.
 */
export const SailAgentDefaults = z.object({
  runner: RunnerChoice,
  /** Headless: `--max-budget-usd`, for Claude Code only (Codex, Copilot CLI and Antigravity have no cap). */
  budgetUsd: z.number().positive().max(100),
  /** Headless: the run is stopped after this long. */
  timeoutMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60),
  /** T3: the most access a thread gets; "default" is T3's own default, which is also the ceiling. */
  t3Access: z.union([z.literal("default"), T3RuntimeMode]),
});
export type SailAgentDefaults = z.infer<typeof SailAgentDefaults>;

/** The agent defaults' keys: an automation's config field of the same key overrides the board's value. */
export const AGENT_DEFAULT_KEYS = Object.keys(SailAgentDefaults.shape) as ReadonlyArray<keyof SailAgentDefaults>;

export const DEFAULT_AGENT_DEFAULTS: SailAgentDefaults = {
  runner: "auto",
  budgetUsd: 5,
  timeoutMinutes: 60,
  t3Access: "default",
};

/** Engine-wide limits. Caps and quiet hours apply only to automations that start an agent. */
export const SailEngineSettings = z.object({
  /** Agent runs at once. */
  maxConcurrent: z.number().int().min(1).max(10),
  /** Agent runs started per day (local time); null is no cap. */
  dailyRunCap: z.number().int().min(1).max(1000).nullable(),
  /** Spend on agent runs per day, in USD; null is no cap. */
  dailySpendCapUsd: z.number().positive().max(10_000).nullable(),
  /** No agent runs start between `start` and `end` (local time, may wrap midnight) while on. Equal times are no window. */
  quietHours: z.object({ enabled: z.boolean(), start: ClockTime, end: ClockTime }),
  /** Preview everything: every automation records what would run, as skipped runs, and does nothing. */
  dryRun: z.boolean(),
  /** Days a finished headless run's worktree is kept when its PR hasn't merged; clean ones are then removed. */
  worktreeRetentionDays: z.number().int().min(1).max(365),
  /**
   * What agent automations run with when no scope of theirs sets it. Review rounds, comment rounds and the fix
   * threshold were engine settings before 044_autopilot_agent_defaults moved them into Review PRs and Fix PRs.
   */
  agentDefaults: SailAgentDefaults,
});
export type SailEngineSettings = z.infer<typeof SailEngineSettings>;

export const DEFAULT_SAIL_ENGINE: SailEngineSettings = {
  maxConcurrent: 1,
  dailyRunCap: null,
  dailySpendCapUsd: null,
  quietHours: { enabled: false, start: "22:00", end: "07:00" },
  dryRun: false,
  worktreeRetentionDays: 7,
  agentDefaults: DEFAULT_AGENT_DEFAULTS,
};

export const UpdateSailEngineInput = SailEngineSettings.extend({
  quietHours: SailEngineSettings.shape.quietHours.partial(),
  agentDefaults: SailAgentDefaults.partial(),
}).partial();
export type UpdateSailEngineInput = z.infer<typeof UpdateSailEngineInput>;

/** Whether `minutes` past local midnight falls in the window. Equal ends are no window. */
export function inQuietHours(quiet: SailEngineSettings["quietHours"], minutes: number): boolean {
  if (!quiet.enabled || quiet.start === quiet.end) return false;
  const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * Why a skipped run stopped short of its work for now, to be done again later. Shown as "Deferred", not as a plain
 * skip.
 * - `head_moved`: the PR's head moved on before or while it ran, so the new head is acted on next.
 * - `rate_limited`: the git host's API limit ran out. The run's `output.retryAt` says when it resets; the engine then
 *   does the work again (RateLimitDeferralOutput).
 */
export const SailRunDeferral = z.enum(["head_moved", "rate_limited"]);
export type SailRunDeferral = z.infer<typeof SailRunDeferral>;

export const DEFERRAL_TEXT: Record<SailRunDeferral, string> = {
  head_moved: "head moved",
  rate_limited: "API rate limit",
};

/** What a run deferred for a rate limit keeps in its `output`: the host that refused, and when to try again. */
export const RateLimitDeferralOutput = z.object({ rateLimitedHost: z.string(), retryAt: z.string() }).loose();
export type RateLimitDeferralOutput = z.infer<typeof RateLimitDeferralOutput>;

/** Where a run ran: the board's machine it was replayed from (fleet.md#sail-on-the-machine). */
export const RunMachine = z.object({ id: z.string(), name: z.string() });
export type RunMachine = z.infer<typeof RunMachine>;

/**
 * On a runner, what the board did before the machine took the work over (a held task's earlier runs, a pinned
 * automation's): kept as history its engine counts, never its own, so its limits and clean-up leave it out.
 */
export const BOARD_HISTORY: RunMachine = { id: "board", name: "the board" };

/**
 * What a run sent to a machine brings back beside what it recorded: the tokens its headless agent reported, which Cortex
 * stores as the run's usage, since the session's files stay on the machine (token-usage.md#on-a-connected-machine).
 */
export const MachineRunUsage = z.object({ usage: z.array(ModelTokenUsage).default([]) });
export type MachineRunUsage = z.infer<typeof MachineRunUsage>;

export const SailRun = z.object({
  id: z.string(),
  automation: z.string(),
  taskId: z.string().nullable(),
  projectId: z.string().nullable(),
  dedupeKey: z.string(),
  status: SailRunStatus,
  /** What the action did, or would do in dry-run. */
  summary: z.string(),
  dryRun: z.boolean(),
  /** How an agent action ran (set by the runner): "t3", "headless" or "terminal". */
  runner: z.string().nullable(),
  sessionId: z.string().nullable(),
  threadUrl: z.string().nullable(),
  worktreePath: z.string().nullable(),
  costUsd: z.number().nullable(),
  /** What a shell action printed (the tail), or what a dry run of a custom automation would have run. */
  detail: z.string().nullable(),
  /** A shell action's exit code; null when it didn't exit (a timeout) or isn't a shell action. */
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  /** Set on a skipped run that stopped for a reason that defers its work (SailRunDeferral); null otherwise. */
  deferred: SailRunDeferral.nullable(),
  needsAttention: z.boolean(),
  /** When the user dismissed the flag; the run stays flagged but no longer counts as attention. Null when not. */
  dismissedAt: z.string().nullable(),
  /** A structured result the action left for later automations to read (the PR review's verdict); null when none. */
  output: z.record(z.string(), z.unknown()).nullable(),
  /** What an agent run ran on: provider, model, effort and where the choice came from; null for other runs and older ones. */
  model: RunModelRecord.nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  updatedAt: z.string(),
  /** The connected machine whose Sail made the run; absent or null for a run made here. */
  machine: RunMachine.nullable().optional(),
  /**
   * The connected machine this server sent its own run to, for work without a task (workPlace.ts); absent or null for
   * every other run. A run on a held task is on the task's machine.
   */
  sentTo: RunMachine.nullable().optional(),
  /**
   * The folder the run worked from on the machine it ran on: its project's checkout there when it started. Absent or
   * null for a run with no project folder, and for runs from before it was kept (or from a machine that doesn't).
   */
  checkoutPath: z.string().nullable().optional(),
});
export type SailRun = z.infer<typeof SailRun>;

/** A run that hasn't finished: what lanes, epic bands and cards say Sail is doing. */
export const SailActiveRun = SailRun.pick({
  id: true,
  automation: true,
  taskId: true,
  projectId: true,
  status: true,
  summary: true,
  createdAt: true,
  startedAt: true,
  runner: true,
  machine: true,
}).extend({
  /**
   * The run only looks at a PR or records what was decided about it (why it can't merge, giving up on it), so it must
   * not read as merging, fixing or reviewing it; not stored, read from the dedupe key.
   */
  checksOnly: z.boolean(),
  /** The epic the run's task is in, so an epic's button can spin; not stored, read from the task. */
  epicId: z.string().nullable(),
});
export type SailActiveRun = z.infer<typeof SailActiveRun>;

/** What the board shows of Sail at a glance; sent in the snapshot and with every sail.changed. */
export const SailStatus = z.object({
  paused: z.boolean(),
  active: z.array(SailActiveRun),
});
export type SailStatus = z.infer<typeof SailStatus>;

/** An automation paused in one project after failing there `SAIL_AUTO_PAUSE_FAILURES` times in a row. */
export const SailAutoPause = z.object({
  automation: z.string(),
  projectId: z.string(),
  projectTitle: z.string(),
  /** "Failed 3 times in a row. The last: …". */
  reason: z.string(),
  pausedAt: z.string(),
});
export type SailAutoPause = z.infer<typeof SailAutoPause>;

/** What a hint's one click does. */
export const SailHintAction = z.discriminatedUnion("kind", [
  /** Sets one config key of the automation at the board scope, keeping the rest of the board's own config. */
  z.object({ kind: z.literal("board_config"), label: z.string(), key: z.string(), value: z.unknown() }),
  /** Flags these tasks for Sail. */
  z.object({ kind: z.literal("flag_tasks"), label: z.string(), taskIds: z.array(z.string()).min(1) }),
  /** Hands an agent the failures to look into: copies this prompt. */
  z.object({ kind: z.literal("ask_agent"), label: z.string(), prompt: z.string() }),
  /** Opens Agent controls. */
  z.object({ kind: z.literal("open_limits"), label: z.string() }),
]);
export type SailHintAction = z.infer<typeof SailHintAction>;

/**
 * A rule-based suggestion for tuning an automation (no model reads anything), with one click to apply it. `id` names
 * the situation, so a dismissed hint comes back only when the situation changes (a new give-up, other tasks, a new
 * failure, another week or day). Applying one dismisses it too.
 */
export const SailHint = z.object({
  id: z.string(),
  /** The automation it is about; null for Sail as a whole (a daily cap). */
  automation: z.string().nullable(),
  tone: z.enum(["info", "warning", "danger"]),
  text: z.string(),
  action: SailHintAction,
  /** What the toast says once applied. */
  done: z.string().optional(),
});
export type SailHint = z.infer<typeof SailHint>;

/**
 * Something in Sail only the user can sort out, for the Needs you list: a failed run still flagged on its task
 * (a task-less failure isn't flagged; its automation's row shows it),
 * an automation or a change an agent proposed, or an automation that can't run as set up (a tool slot or variable
 * missing).
 */
export const SailNeed = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("failed_run"),
    run: SailRun,
    /** The automation's title, or its key when it is gone. */
    title: z.string(),
    /** "#12 Rewrite the cart drawer". Only a run on a task is flagged, so there always is one. */
    task: z.string(),
  }),
  /** On a cloud board: an automation an agent wrote, or a change to one, that waits for the owner's yes. */
  z.object({
    kind: z.literal("automation_request"),
    automation: z.string(),
    name: z.string(),
    change: z.boolean(),
    createdBy: z.string(),
    createdAt: z.string(),
  }),
  z.object({
    kind: z.literal("setup"),
    automation: z.string(),
    title: z.string(),
    /** What is missing, as the automation's `blocked` or `needs` says it. */
    reason: z.string(),
  }),
  /**
   * Another person's PR Review PRs found clean, but that only the user can approve: the approval gate stopped it (a
   * sensitive path, a required check, no linked issue) or Approve is off. Gone once the PR is approved, closed or moves.
   */
  z.object({
    kind: z.literal("pr_approval"),
    url: z.string(),
    /** "acme/app#42". */
    pr: z.string(),
    title: z.string(),
    author: z.string().nullable(),
    /** What stopped the approval, e.g. "touches sensitive paths: .github/workflows/ci.yml". */
    reason: z.string(),
    since: z.string(),
  }),
]);
export type SailNeed = z.infer<typeof SailNeed>;

/** `GET /api/sail`: engine settings, pause and the catalogue, and what the page's status strip reads. */
/**
 * A built-in automation that is part of another one (Task sessions, of Orchestrate): no switch or settings of its own,
 * so it isn't in the automations list; its runs are listed under its parent's in the run history.
 */
export const SailAutomationPart = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  /** The key of the automation whose switch and settings it goes by. */
  partOf: z.string(),
});
export type SailAutomationPart = z.infer<typeof SailAutomationPart>;

/** Another board of the server where projects or epics have an automation on with a switch of their own. */
export const SailElsewhere = z.object({
  automation: z.string(),
  /** The board's name. */
  board: z.string(),
  /** It is only in Preview there. */
  preview: z.boolean(),
});
export type SailElsewhere = z.infer<typeof SailElsewhere>;

export const SailOverview = z.object({
  paused: z.boolean(),
  engine: SailEngineSettings,
  automations: z.array(SailAutomation),
  /** Automations that are part of one in `automations` and so aren't listed there. */
  parts: z.array(SailAutomationPart).default([]),
  /**
   * Since local midnight: real agent runs started (as the daily run cap counts them) and what runs cost. On a cloud
   * server, what its machines' runs come to, for it starts none itself.
   */
  today: z.object({ agentRuns: z.number().int(), spendUsd: z.number() }),
  /** Failed runs (newest first), PRs waiting for the user's approval (oldest first), drafts, then setup gaps. */
  needsYou: z.array(SailNeed),
  /** Automations that paused themselves in a project after failing there in a row, newest first. */
  autoPaused: z.array(SailAutoPause),
  /** Tuning hints not dismissed, for Needs you and each automation's detail. */
  hints: z.array(SailHint),
  /**
   * Where the server's other boards that run have an automation on by a project's or an epic's own switch, which the one
   * for every project doesn't change and this board doesn't show.
   */
  elsewhere: z.array(SailElsewhere).default([]),
  /** Each automation's latest real run that has finished, for its row in the list; none for one that never ran. */
  lastRuns: z.array(z.object({ automation: z.string(), status: SailRunStatus, at: z.string() })),
  /** Each automation's dry runs ("would …") over the last 7 days, for its Preview hint; none for one with none. */
  previewRuns: z.array(z.object({ automation: z.string(), count: z.number().int() })),
});
export type SailOverview = z.infer<typeof SailOverview>;

/**
 * Why Orchestrate's next slot in a project won't start a run, the first that applies: switched off there, Pause Sail,
 * no machine that can take it (a cloud server's; `OrchestrateState.wait` says why), quiet hours at the slot, a daily cap
 * reached, nothing to look at, or nothing new since its last look (`orchestrateChanged`).
 */
export const OrchestrateHold = z.enum(["off", "paused", "machine", "quiet_hours", "daily_cap", "idle", "unchanged"]);
export type OrchestrateHold = z.infer<typeof OrchestrateHold>;

/** Attention that is the user's to answer: an orchestrator can only wait on it. */
const WAITING_ON_USER = new Set(["agent_request", "session_needs_input", "machine_disconnected", "choose_machine"]);

/**
 * A T3 thread or Claude Code session on the task is at work now (a follow-up thread is the user's, so it doesn't
 * count). Fix PRs' attempt on a PR runs in one, so whatever the PR's threads ask may be answered by it.
 */
const agentAtWork = (links: TaskSummary["links"]): boolean =>
  links.some(
    (l) =>
      (l.kind === "t3_thread" && l.role !== "followup" && l.snapshot?.status === "working") ||
      (l.kind === "agent_session" && l.snapshot?.status === "busy"),
  );

/**
 * A task Orchestrate has a reason to look at: work going on, something wrong with it (a failed start included), a
 * Review task it may merge, or a Review task whose PR is green but stuck on review threads nobody answered
 * (`isStalledPr`), flagged for auto-merge or not. One waiting on the user isn't, nor a Review task with nothing wrong
 * that only the user merges, or a project whose work all waits on them would start a paid run every slot; a stuck PR
 * stops counting once every thread ends with the user's (or Sail's) reply, and doesn't count while a thread or
 * session on the task is at work (Fix PRs answering it, say), when Orchestrate would only leave it alone. Planned tasks are Start planned's to
 * start, so they count only once flagged. Manual tasks are the user's, so they never count. A project with none of
 * these is idle: its slots don't run.
 */
export const orchestrateNeedsLooking = (
  t: Pick<TaskSummary, "archivedAt" | "status" | "attention" | "autoMerge" | "manual" | "links">,
): boolean =>
  t.archivedAt === null &&
  !t.manual &&
  t.status !== "done" &&
  !t.attention.some((a) => WAITING_ON_USER.has(a.kind)) &&
  (t.status === "in_progress" ||
    (t.status === "review" &&
      (t.autoMerge === true ||
        (t.links.some((l) => l.kind === "pr" && isStalledPr(l.snapshot)) && !agentAtWork(t.links)))) ||
    t.attention.length > 0);

/**
 * The actor the board records an Orchestrate run's writes under (its notes, its requests for attention), and the
 * engine's own request at the last stall bucket. They are Orchestrate's, so they don't count as the task's activity.
 */
export const ORCHESTRATE_ACTOR = "orchestrate";

/**
 * How long a task Orchestrate looks at has been quiet, in steps: under 30 minutes, then 30 minutes, 2 hours, 8 hours
 * and 24 hours. Crossing one changes the task's fingerprint, so a stall that outlives a look is looked at again, less
 * and less often. At the last one the engine asks the user instead (`ORCHESTRATE_ESCALATE_BUCKET`).
 */
export const ORCHESTRATE_STALL_MINUTES = [30, 120, 480, 1440] as const;
export const ORCHESTRATE_ESCALATE_BUCKET = ORCHESTRATE_STALL_MINUTES.length;

/** Which stall bucket `quietSince` falls in at `now`: 0 is under the first step. */
export function orchestrateStallBucket(quietSince: string, now: Date): number {
  const minutes = (now.getTime() - new Date(quietSince).getTime()) / 60_000;
  return ORCHESTRATE_STALL_MINUTES.filter((m) => minutes >= m).length;
}

export type OrchestrateFingerprintTask = Pick<
  TaskSummary,
  "id" | "archivedAt" | "status" | "attention" | "autoMerge" | "manual" | "links"
> & {
  /** The task's last activity that isn't Orchestrate's own (see `orchestrateQuietSince`). */
  quietSince: string;
  /**
   * The newest Sail run whose flag stands on the task. A run that fails again flags the task with the same kind
   * and often the same message, and is still something new.
   */
  flaggedRunId?: string | null;
};

/**
 * When the task last showed signs of life: the latest of its last board activity by anyone but Orchestrate and
 * Sail, its threads' last activity, a session's end, and its PRs' head commits (a push by Fix PRs writes nothing
 * to the board). A session or thread at work now is activity now (a reviewer can run for 40+ minutes and write nothing
 * to the board).
 */
export function orchestrateQuietSince(
  t: Pick<TaskSummary, "links" | "createdAt">,
  lastBoardActivity: string | null,
  now: Date,
): string {
  if (agentAtWork(t.links)) return now.toISOString();
  const times = [lastBoardActivity ?? t.createdAt];
  for (const l of t.links) {
    if (l.kind === "t3_thread" && l.role !== "followup" && l.snapshot?.lastActivityAt) {
      times.push(l.snapshot.lastActivityAt);
    }
    if (l.kind === "agent_session" && l.snapshot?.endedAt) times.push(l.snapshot.endedAt);
    if (l.kind === "pr" && l.snapshot?.headCommittedAt) times.push(l.snapshot.headCommittedAt);
  }
  return times.reduce((a, b) => (new Date(b) > new Date(a) ? b : a));
}

/**
 * What Orchestrate would find in a project, one entry per task it has a reason to look at (`orchestrateNeedsLooking`):
 * the task's status, its attention kinds, each PR's state, head, checks and mergeability, each session's state, and
 * its stall bucket. Sorted, so the same board gives the same entries.
 */
export function orchestrateFingerprint(tasks: readonly OrchestrateFingerprintTask[], now: Date): string[] {
  return tasks
    .filter(orchestrateNeedsLooking)
    .map((t) => orchestrateEntry(t, now))
    .sort();
}

/** One task's entry in `orchestrateFingerprint`: what it looks like, then `|quiet:<stall bucket>`. */
export function orchestrateEntry(t: OrchestrateFingerprintTask, now: Date): string {
  const parts = [
    t.id,
    t.status,
    // Each reason's key and fingerprint change exactly when a new problem replaces the one seen (another blocked
    // step, a session failing again), which its kind alone doesn't show.
    t.attention
      .map((a) => `${a.kind}:${a.key}:${a.fingerprint}`.replaceAll("|", "/"))
      .sort()
      .join(";"),
    ...(t.flaggedRunId ? [`run:${t.flaggedRunId}`] : []),
    ...t.links.flatMap((l) => {
      if (l.kind === "pr") {
        const s = l.snapshot;
        return [`pr:${l.id}:${s ? `${s.state}/${s.headOid ?? ""}/${s.checks}/${s.mergeable}` : "-"}`];
      }
      if (l.kind === "t3_thread" && l.role !== "followup") {
        return [`t3:${l.id}:${l.snapshot ? `${l.snapshot.status}/${l.snapshot.settled ? "settled" : ""}` : "-"}`];
      }
      if (l.kind === "agent_session") return [`session:${l.id}:${l.snapshot?.status ?? "-"}`];
      return [];
    }),
    `quiet:${orchestrateStallBucket(t.quietSince, now)}`,
  ];
  return parts.join("|");
}

/**
 * Whether a scheduled slot has something new to look at since the run that left `last`: an entry that run didn't
 * see. A task that has dropped out (done, or now waiting on the user) needs no look, so it doesn't count. No
 * fingerprint (a run from before them, or one that failed) always counts as changed.
 */
export const orchestrateChanged = (current: readonly string[], last: readonly string[] | null): boolean =>
  last === null || current.some((entry) => !last.includes(entry));

/**
 * Whether the look that left `last` saw the task stuck already, as it is now (`entry`, from `orchestrateEntry`): the
 * same in everything but its quiet, and in the bucket before the last (8 hours) or later. Only such a task has
 * outlived Orchestrate's looks; one found quiet for a day without one, or changed since (a new head, a session that
 * ended), gets a look first.
 */
export function orchestrateSeenStuck(last: readonly string[] | null, entry: string): boolean {
  const split = (e: string) => {
    const at = e.lastIndexOf("|quiet:");
    return { state: e.slice(0, at), bucket: Number(e.slice(at + "|quiet:".length)) };
  };
  const now = split(entry);
  const seen = last?.map(split).find((e) => e.state === now.state);
  return seen !== undefined && seen.bucket >= ORCHESTRATE_ESCALATE_BUCKET - 1;
}

/** `GET /api/sail/orchestrate/:projectId`: Orchestrate in one project, for its section of the lane popover. */
export const OrchestrateState = z.object({
  enabled: z.boolean(),
  everyMinutes: z.number().int(),
  /** The next slot (`minutesSlotsIn`): when the next check is due, not a promise of a run. */
  nextSlotAt: z.string(),
  /** Whose clock the slots go by: the board's (ADR 0044). */
  timeZone: z.string().optional(),
  /** The machine it runs on (on Any machine, the one a look would pick now); null without one. */
  machineName: z.string().nullish(),
  /** Why that machine can't take a look now; null when it can. */
  wait: WorkWait.nullish(),
  /** When quiet hours end where it runs ("07:00"), by that clock. */
  quietUntil: z.string().optional(),
  /** Why that slot won't run; null when it will, if there is still something to look at by then. */
  hold: OrchestrateHold.nullable(),
  /** A run is queued or running in the project. */
  running: z.boolean(),
  /** When Run now was asked for, until its run is recorded; null when there is no request. */
  requestedAt: z.string().nullable(),
  /** The project's latest real Orchestrate run, finished or not. */
  lastRun: SailRun.nullable(),
});
export type OrchestrateState = z.infer<typeof OrchestrateState>;

export { RETRIED_PREFIX, isRetried, unretiredKey };

/**
 * The key (`handover:<task>:<runId>`) an old board's Start planned run took when it handed its task to a machine that
 * ran Sail itself. Nothing makes one now; runs brought from old boards and dumps may still have it. Such a run started
 * no agent, and has no Retry.
 */
export const HANDOVER_KEY_PREFIX = "handover:";

/**
 * Whether a later Review PRs run answers an earlier one, by their dedupe keys (retired or not): the rule for both
 * retrying a run (`isSupersededRun`) and its needs-attention flag. Review PRs makes several runs on one task, so a
 * later one needn't be about the same work:
 * - a reviewer's run is answered by the same reviewer's next one on that PR, or by any run on it at another head, but
 *   never by another reviewer's, nor the hand-off, at its own head: the PR still waits for that reviewer;
 * - a hand-off, by any later run on that PR;
 * - a review of another person's PR, by a later review of that PR;
 * - anything else (a failed read of other people's PRs), by any later run.
 */
export function reviewRunAnswers(laterKey: string, earlierKey: string): boolean {
  const earlier = unretiredKey(earlierKey);
  const later = unretiredKey(laterKey);
  const repoPr = repoPrKeyPrefixOf(earlier);
  if (repoPr !== null) return repoPrKeyPrefixOf(later) === repoPr;
  const run = parseTaskPrRunKey(earlier);
  if (!run) return true;
  const next = parseTaskPrRunKey(later);
  if (next?.linkId !== run.linkId) return false;
  if (run.kind === "handoff" || next.headOid !== run.headOid) return true;
  return next.kind === "review" && next.slotId === run.slotId;
}

/**
 * Whether the same automation has made a real run on the same task (or, for a task-less run, in the same project)
 * since this one; for Review PRs, one that answers it (`reviewRunAnswers`). A superseded run's work is history: retrying it would redo nothing, yet drop it from the rounds and
 * attempts its automation counts. `others` is newest first, as the board lists runs: when it holds the run, the runs
 * before it are the later ones, since two runs made in one millisecond share a `createdAt` and only the list's order
 * (rowid) tells them apart. A run not in the list is compared by time.
 */
export function isSupersededRun(
  run: Pick<SailRun, "id" | "automation" | "taskId" | "projectId" | "createdAt" | "dedupeKey">,
  others: readonly Pick<SailRun, "id" | "automation" | "taskId" | "projectId" | "dryRun" | "createdAt" | "dedupeKey">[],
): boolean {
  // Fix PRs' notice that it gave up stands until retried, which grants its budget a fresh start: Fix PRs' other runs
  // on the task (another budget's attempt, a read of its threads) don't answer it.
  if (run.automation === SAIL_FIX_PRS && run.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX)) return false;
  const at = others.findIndex((o) => o.id === run.id);
  const later = at >= 0 ? others.slice(0, at) : others.filter((o) => o.createdAt > run.createdAt);
  return later.some(
    (o) =>
      !o.dryRun &&
      o.automation === run.automation &&
      (run.automation !== SAIL_REVIEW_PRS || reviewRunAnswers(o.dedupeKey, run.dedupeKey)) &&
      (run.taskId ? o.taskId === run.taskId : o.taskId === null && o.projectId === run.projectId),
  );
}

/**
 * Whether a run can be retried: a real run that ended failed or skipped (but not a skipped task session or a hand-over
 * to a machine), hasn't been retried already and, given the runs around it, hasn't been superseded by a later run
 * of its automation (`isSupersededRun`).
 */
export const canRetryRun = (
  run: Pick<SailRun, "id" | "automation" | "taskId" | "projectId" | "createdAt" | "dryRun" | "status" | "dedupeKey">,
  others: Parameters<typeof isSupersededRun>[1] = [],
): boolean =>
  !run.dryRun &&
  (run.status === "failed" || run.status === "skipped") &&
  // A skipped task session did nothing: Orchestrate asks for a new one instead (taskSessions.ts' retryRefusal).
  !(run.automation === SAIL_TASK_SESSIONS && run.status === "skipped") &&
  !isRetried(run.dedupeKey) &&
  !run.dedupeKey.startsWith(HANDOVER_KEY_PREFIX) &&
  !isSupersededRun(run, others);

/** The Logbook line for a `sail_run` entry (after the actor), shared by the panel and MCP results. */
export function sailRunEventText(payload: Record<string, unknown>): string {
  const text = (key: string) => (typeof payload[key] === "string" ? payload[key] : null);
  const title = text("title") ?? text("automation") ?? "an automation";
  const summary = text("summary") ?? "";
  switch (text("status")) {
    case "running":
      return `started ${title}: ${summary}`;
    case "succeeded":
      return `finished ${title}: ${summary}`;
    case "failed":
      return `${title} failed: ${text("error") ?? summary}`;
    case "retried":
      if (payload.reason === "restart") {
        return `${title} will try again, since the board restarted while it was going: ${summary}`;
      }
      if (payload.reason === "rate_limit") {
        return `${title} will try again, now that the API rate limit has reset: ${summary}`;
      }
      return `asked ${title} to try again: ${summary}`;
    case "dismissed":
      return `dismissed the ${title} flag: ${summary}`;
    // A run failed as its machine couldn't be reached, read again once it could (fleet.md).
    case "corrected": {
      const machine = text("machine") ?? "its machine";
      return text("outcome") === "failed"
        ? `${title} read again on ${machine} once it could be reached: ${text("error") ?? summary}`
        : `${title} finished after all, as ${machine} said once it could be reached again: ${summary}`;
    }
    default:
      return payload.dryRun === true ? `${title} (dry run): ${summary}` : `skipped ${title}: ${summary}`;
  }
}
