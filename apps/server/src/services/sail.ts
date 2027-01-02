import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  awaitsFirstYes,
  taskLabel,
  AUTOMATION_WEEK_DAYS,
  AUTOMATION_WEEK_LAST_RUNS,
  SAIL_ACTIVE_STATUSES,
  SAIL_ACTOR,
  SAIL_AUTO_ARCHIVE,
  SAIL_AUTO_PAUSE_FAILURES,
  SAIL_PASSING_PAUSE_MINUTES,
  SAIL_START_PLANNED,
  automationHints,
  automationTitleOf,
  autoPauseReason,
  latePauseReason,
  failureStreak,
  SAIL_FIX_PRS,
  SAIL_IMPROVE,
  SAIL_REVIEW_PRS,
  BOARD_RESTARTED_ERROR,
  CUSTOM_AUTOMATION_PREFIX,
  customAutomationId,
  customAutomationKey,
  SailEngineSettings,
  SailKeptReason,
  capHandover,
  DEFAULT_SAIL_ENGINE,
  CHECK_FAILED_KEY_PREFIX,
  FIX_GAVE_UP_KEY_PREFIX,
  MAIN_HOLD_KEY_PREFIX,
  REVIEW_HANDOFF_KEY_PREFIX,
  REVIEW_POLL_FAILED_KEY_PREFIX,
  FIX_VERDICT_KEY_PREFIX,
  FIX_RESOLVE_KEY_PREFIX,
  isRetried,
  isSupersededRun,
  parseLogins,
  resolveSail,
  ReviewSkillRef,
  RateLimitDeferralOutput,
  RETRIED_PREFIX,
  RUN_DELETE_MIN_AGE_MS,
  RUN_PAGE_DEFAULT,
  ScheduledAgentRunOutput,
  unretiredKey,
  type AutomationWeek,
  type SailAutoPause,
  type SailAutomation,
  type SailModeSource,
  type SailHint,
  type SailNeed,
  type SailOverview,
  type RunAgent,
  type SailRun,
  type SailRunPage,
  type RunMachine,
  type OwnSailLimits,
  type SailLimits,
  type MachineSailConfig,
  type UpdateSailLimitsInput,
  OwnSailLimits as OwnSailLimitsSchema,
  SailLimits as SailLimitsSchema,
  limitsOf,
  type SailElsewhere,
  type SailModeRow,
  type SailScopeEntry,
  type SailScopeKind,
  type SailSetting,
  type SailStatus,
  type DeleteSailRunsInput,
  type DeleteSailRunsResult,
  type ListSailRunsQuery,
  type UpdateSailEngineInput,
  type TaskSummary,
  type UpdateSailSettingInput,
  isOnMode,
  PREVIEW_WINDOW_MS,
  type AgentHarness,
} from "@repo/contracts";
import { startOfDay, type OthersOnMachine } from "../sail/limits.ts";
import { agentDefaultsFor } from "../sail/runnerOptions.ts";
import type { ActionResult, Automation, AutomationConfig, Candidate, RunPatch } from "../sail/types.ts";
import type { Repos } from "../db/repos/index.ts";
import type { AgentRun, RunDeleteFacts, WeekRun } from "../db/repos/sailRuns.ts";
import { AppError } from "../errors.ts";
import type { Core, Effects } from "./core.ts";
import {
  ADOPTED_PREFIX,
  ADOPTED_TASK_MARK,
  SAIL_DISMISSED_HINTS_KEY,
  SAIL_ENGINE_KEY,
  SAIL_IMPROVE_KEY,
  SAIL_MACHINE_TOTALS_KEY,
  SAIL_PAUSED_KEY,
} from "./sailKeys.ts";
import type { NotificationsService } from "./notifications.ts";
import type { Services } from "./types.ts";

export { SAIL_ENGINE_KEY, SAIL_PAUSED_KEY };
const DISMISSED_HINTS_MAX = 200;

/** The engine settings stored, over the defaults; a value that no longer parses falls back to them. */
export function loadSailEngine(repos: Repos): SailEngineSettings {
  // One row, not the whole table: the service reads it on every resolve, for the agent defaults.
  const raw = repos.settings.get(SAIL_ENGINE_KEY);
  const stored = raw && typeof raw === "object" ? (raw as Partial<Record<keyof SailEngineSettings, unknown>>) : {};
  const agentDefaults = stored.agentDefaults && typeof stored.agentDefaults === "object" ? stored.agentDefaults : {};
  const parsed = SailEngineSettings.safeParse({
    ...DEFAULT_SAIL_ENGINE,
    ...stored,
    agentDefaults: { ...DEFAULT_SAIL_ENGINE.agentDefaults, ...agentDefaults },
  });
  return parsed.success ? parsed.data : DEFAULT_SAIL_ENGINE;
}

/** The epic a run on this task belongs to: its parent, or itself for an epic (Auto-archive runs on epic cards). */
const epicOf = (task: { id: string; kind: string; parentId: string | null } | null | undefined): string | null =>
  (task?.kind === "epic" ? task.id : task?.parentId) || null;

/** The keys of the runs that only look at a PR or record something about it (SailActiveRun.checksOnly). */
const CHECKS_ONLY_KEY_PREFIXES = [
  MAIN_HOLD_KEY_PREFIX,
  FIX_GAVE_UP_KEY_PREFIX,
  FIX_VERDICT_KEY_PREFIX,
  FIX_RESOLVE_KEY_PREFIX,
  REVIEW_HANDOFF_KEY_PREFIX,
  REVIEW_POLL_FAILED_KEY_PREFIX,
];

/** Pause and the runs in flight: what sail.changed and the board snapshot carry. */
export function loadSailStatus(repos: Repos): SailStatus {
  return {
    paused: repos.settings.get(SAIL_PAUSED_KEY) === true,
    active: repos.sailRuns
      .withStatus(SAIL_ACTIVE_STATUSES)
      .map(
        ({ id, automation, taskId, projectId, dedupeKey, status, summary, createdAt, startedAt, runner, machine }) => ({
          id,
          automation,
          taskId,
          projectId,
          status,
          summary,
          createdAt,
          startedAt,
          runner,
          machine: machine ?? null,
          checksOnly: CHECKS_ONLY_KEY_PREFIXES.some((prefix) => dedupeKey.startsWith(prefix)),
          epicId: taskId ? epicOf(repos.tasks.get(taskId)) : null,
        }),
      ),
  };
}

/** Whether Dream can learn from an automation's runs: they start an agent, and it isn't Dream itself. */
export const improvable = (a: Pick<Automation, "key" | "needsAgent">): boolean =>
  a.needsAgent && a.key !== SAIL_IMPROVE;

/**
 * `defaults`: what applies where no scope sets a key, the board's agent defaults included. `improve`: whether the user
 * let machines suggest improvements to it, for one that can have them (`improvable`).
 */
export const describeAutomation = (
  a: Automation,
  defaults: SailAutomation["defaults"] = a.defaults,
  improve = false,
): SailAutomation => ({
  key: a.key,
  title: a.title,
  description: a.description,
  needsAgent: a.needsAgent,
  epicScope: a.epicScope ?? true,
  needsRepo: a.needsRepo ?? false,
  alwaysOn: a.alwaysOn ?? false,
  group: a.group ?? "yours",
  blocked: a.blocked ?? null,
  fields: a.fields,
  defaults,
  improve: improvable(a) ? improve : null,
});

/** An automation's effective state for one project (or the board, with null). */
export interface ResolvedAutomation {
  /** On or in Preview. */
  enabled: boolean;
  /** In Preview: its runs here are dry runs. */
  preview: boolean;
  /** The scope whose switch decided it. */
  source: SailModeSource;
  /** Parsed over the automation's defaults; null when the stored config no longer parses. */
  config: AutomationConfig | null;
  /** The scope whose own config has the key, the most specific one; a key left out is the automation's default. */
  configSource: Readonly<Partial<Record<string, SailScopeKind>>>;
}

export interface RecordRunInput {
  automation: string;
  candidate: Candidate;
  dryRun: boolean;
  /** The machine the run is sent to (`placement.sendsTo`). */
  sentTo?: RunMachine | null;
  /** On a cloud server, the machine a task's run goes to with its task (`placement.countsOn`), whose limit it counts toward. */
  ranOn?: string | null;
  /**
   * Whether the run starts an agent, from the automation the engine launches it with, which an edit during the pass
   * doesn't change. Unsaid, it counts as one.
   */
  startsAgent?: boolean;
}

/** Sail settings, the engine's limits and pause, and the run history (docs/features/sail.md). */
export interface SailService {
  overview(): SailOverview;
  status(): SailStatus;
  /** How many runs `status` has as active, without reading them or any setting: a machine is asked every half minute. */
  activeCount(): number;
  automations(): readonly Automation[];
  engine(): SailEngineSettings;
  /** Whether this server can run an agent at all: not in the cloud. */
  runsAgents(): boolean;
  /** The agents the other boards of this server have at work, which take the same computer's room (ADR 0033). */
  agentsElsewhere(): number;
  /**
   * On a runner with a store for each of several boards (ADR 0038): the machine's limits for all of them and what the
   * other stores use; null anywhere else, and before the board has sent the limits.
   */
  machineShare(at: Date): (OthersOnMachine & { totals: SailLimits }) | null;
  /**
   * On a board: the same for a connected machine that works for several boards of this server, by what the other
   * boards have taken of it; null for a machine of this board alone.
   */
  machineShareOn(machineId: string, at: Date): (OthersOnMachine & { totals: SailLimits }) | null;
  updateEngine(input: UpdateSailEngineInput): SailEngineSettings;
  /**
   * The automations whose runs Dream may review on each machine and suggest changes to (opt-in, each
   * on its own page): keys of ones the board has that it can learn from (`improvable`).
   */
  improveOptIns(): string[];
  /** Lets machines suggest improvements to an automation, or stops them. VALIDATION for one Dream can't learn from. */
  setImprove(automation: string, improve: boolean): void;
  /** Pause Sail: no new runs start; runs already going finish. */
  setPaused(paused: boolean): SailStatus;
  /**
   * Another board of the server wrote these automations' switches for every project, each with its row as it was
   * before (null for none): what that switched on here starts from now, as it does where it was written.
   */
  switchedElsewhere(switched: ReadonlyMap<string, SailSetting | null>): void;
  /** Everything that is on goes on from now, rather than from what passed while Sail was paused or the board didn't run. */
  startAfresh(): void;
  /**
   * Every automation as seen from a scope: its setting there and what it resolves to. An epic scope needs the
   * project it must be in (`projectId`); any other epic is not found.
   */
  scope(kind: SailScopeKind, id: string | null, projectId?: string): SailScopeEntry[];
  /**
   * Every switch that is set (not Inherit) at any scope, for the Where it runs widget: one read instead of a scope per
   * project and epic. Rows of an archived epic or project are listed too; the UI shows only scopes it has.
   */
  modes(): SailModeRow[];
  /** The automations that a project or an epic of this board has on by its own switch, and whether only in Preview. */
  ownOn(): ReadonlyMap<string, { preview: boolean }>;
  /** The same on the server's other boards that run (ADR 0050). */
  elsewhere(): SailElsewhere[];
  /** The first setting in `config` that the automation doesn't take the value of, by its key; null when it takes all. */
  refusedSetting(automation: string, config: AutomationConfig): string | null;
  /** Sets one automation's mode and/or config at a scope. Inherit with no config removes the row. */
  setScope(
    kind: SailScopeKind,
    id: string | null,
    automation: string,
    input: UpdateSailSettingInput,
    projectId?: string,
  ): SailScopeEntry[];
  /**
   * What the engine uses: on or off, and the config, for the board (null), a project, or a task of the project in
   * `epicId` (an epic that is archived or in another project doesn't count).
   */
  resolve(automation: Automation, projectId: string | null, epicId?: string | null): ResolvedAutomation;
  /**
   * The skills of the user's own chosen in built-in automations' skill settings (Implement skill, Review skill…) for the
   * board (null) or a project, by name, with the automation and the field. A built-in skill isn't one: it is the
   * board's, and the automation's setting names no skill to change.
   */
  chosenSkills(projectId: string | null): Array<{ automation: Automation; field: string; name: string }>;
  /**
   * Projects with an epic, not archived, that switches the automation on (or, unless `live`, into Preview): the engine
   * must look there even when the project is off.
   */
  projectsWithEpicOn(automation: Automation, live?: boolean): ReadonlySet<string>;
  /** Epics with a setting of their own for the automation: their tasks follow the epic, not the project. */
  epicsWithOwnSetting(automation: Pick<Automation, "key" | "epicScope">): ReadonlySet<string>;
  /** Newest first. */
  runsForTask(taskId: string, limit?: number): SailRun[];
  /** Every real run of a task that may have an agent at work: queued or running, or one handed to a thread or session. */
  agentRunsForTask(taskId: string): AgentRun[];
  /** One run. Throws NOT_FOUND. */
  run(runId: string): SailRun;
  /** Newest first. */
  runsForProject(projectId: string, limit?: number): SailRun[];
  /** One automation's runs in a project, newest first. */
  automationRunsForProject(automation: string, projectId: string, limit?: number): SailRun[];
  /** An automation's last seven days, for its This week section. */
  week(automation: string): AutomationWeek;
  /** Hides a tuning hint until its situation changes (its id with it). */
  dismissHint(id: string): void;
  /** Whether the automation paused itself in the project after failing there in a row. */
  isAutoPaused(automation: string, projectId: string): boolean;
  /**
   * An automation's check script ended cleanly in the project: its failed checks so far no longer count towards a
   * pause. Its agents' failures do, as the check works before each of them too. Writes only when there are any to clear.
   */
  checkPassed(automation: string, projectId: string): void;
  /** Lifts an auto-pause; failures count again from now. Publishes sail.changed. */
  resumeAutoPause(automation: string, projectId: string): void;
  /** The automations paused in this project now, newest first. */
  autoPausesIn(projectId: string): SailAutoPause[];
  /**
   * Lifts every pause that is due to lift itself by `now` (only passing errors caused it), as `resumeAutoPause` does.
   * Returns when the next one is, or null.
   */
  liftDuePauses(now: Date): string | null;
  /** One page of an automation's (or every automation's) runs for the history page, newest first. */
  history(query: ListSailRunsQuery): SailRunPage;
  /**
   * Deletes runs by hand (the history page: nothing deletes them automatically), or with `preview` only counts what
   * would go. Runs the engine still reads, or may redo work without, are kept and reported with why: those still
   * queued or running, with a worktree on disk, on a task that isn't done, the latest answer of a scheduled agent in
   * its project, and any under a day old. One transaction; publishes sail.changed.
   */
  deleteRuns(input: DeleteSailRunsInput): DeleteSailRunsResult;
  hasRun(automation: string, dedupeKey: string, dryRun: boolean): boolean;
  /**
   * The handover the last successful run of a scheduled agent left in a project, for its next run; null when it has
   * none yet. A failed run leaves none, so the one before it is passed on.
   */
  lastHandover(automation: string, projectId: string, sentTo?: string): string | null;
  /**
   * The machines real runs of these automations in the project worked on since `since` (ISO), by id: where Dream
   * sends its runs, one to each.
   */
  machinesThatRan(projectId: string, automations: readonly string[], since: string): string[];
  /**
   * For a reader limited to one machine's runs (a Dream run): which of these runs worked on it, and per task the
   * needs-attention message of its runs there alone.
   */
  onMachine(machineId: string): {
    runs(ids: readonly string[]): Set<string>;
    attention(taskIds: readonly string[]): Map<string, string>;
  };
  /** The run that made this headless session of the harness; null when Sail didn't. One with no `model` may be another's. */
  runForSession(sessionId: string, harness: AgentHarness): SailRun | null;
  /**
   * When the board's setting for an automation (its switch or config) last changed; null when it has none. With a
   * project, the latest of the board's and that project's.
   */
  settingChangedAt(automation: string, projectId?: string): string | null;
  /** Finished headless runs that made a worktree, oldest first. */
  finishedWithWorktree(): SailRun[];
  /**
   * Agent runs started and spent since `since`, and agent runs going now: this server's own, or with `machineId` the
   * ones replayed from that machine, so each machine's limit counts only its own runs.
   */
  usage(
    agentAutomations: readonly string[],
    since: string,
    machineId?: string | null,
  ): { started: number; spendUsd: number; active: number };
  /** `usage`'s `active` alone, which reads no run that has ended: what is asked for each machine's room. */
  agentsGoing(agentAutomations: readonly string[], machineId?: string | null): number;
  /**
   * The machine a run works on: the one it was replayed from or sent to, and on Cortex, for a run of a task on a machine,
   * that machine, where it went with the task (ADR 0042). Null for this server's own.
   */
  workedOn(run: Pick<SailRun, "machine" | "sentTo" | "taskId">): string | null;
  /** The runs going on machines (`workedOn`), by what names their agents: its session, or the thread it is starting. */
  runningOnMachines(): Array<{ machineId: string } & RunAgent>;
  /** On a cloud server: the run's agent went to this machine with its task, so it counts toward the machine's limit. */
  ranOn(runId: string, machineId: string): void;
  /** On a cloud server: the machine a run's agent went to (`sentTo`, or what `ranOn` recorded), or null. */
  ranOnOf(run: Pick<SailRun, "id" | "sentTo">): string | null;
  /**
   * On a board: keeps a run a machine's own Sail made, as the machine's log says it stands, under its id and
   * tagged with the machine. A run that newly failed counts toward pausing its automation in the project, as one
   * made here would. Its task's Logbook and notifications travel on their own.
   */
  keepFromMachine(run: SailRun, machine: RunMachine): void;
  /**
   * Ends, as failed, the runs a machine's own Sail has going as the board last heard: the machine was removed, or
   * its database replaced, so nothing will end them. With `taskId`, only those on a task the machine lost: that is the
   * user's own doing, so they ask for nothing. Returns how many.
   */
  endMachineRuns(machineId: string, error: string, taskId?: string): number;
  /**
   * Whether a run is going on the machine: one replayed from it, sent to it, or, on Cortex, of a task whose agent went
   * there (`ranOn`). What a removed or replaced machine can't be left with.
   */
  hasRunsOn(machineId: string): boolean;
  /**
   * The runs an end of this machine would cut short, on the server that runs there too: those whose agent, command or
   * script went to it, and this server's own, which need no machine. With null, this server's own alone.
   */
  runningHere(machineId: string | null): SailRun[];
  /** The tasks of the runs going on the machine (as `hasRunsOn` counts them). */
  taskIdsRunningOn(machineId: string): string[];
  /** Says Sail changed without changing anything here: what a connected machine has of it did. */
  touch(): void;
  /** A connected machine's Sail limits: its own once set, else the board's (`own: false`). */
  machineLimits(machineId: string): MachineLimits;
  /** Sets a machine's limits, partially over what it has now; `reset` goes back to the board's. */
  setMachineLimits(machineId: string, input: UpdateSailLimitsInput): MachineLimits;
  /**
   * What holds the runs Cortex sends a connected machine (ADR 0044): the engine settings with the machine's limits,
   * the totals on a server with several boards, Pause Sail and the approval gate. The machine runs no Sail of its own.
   */
  machineConfig(machineId: string): Omit<MachineSailConfig, "revision">;
  /**
   * Records a candidate as a run: queued, or skipped with "Would …" in dry-run. Null when the dedupe key already
   * has one (another pass got there first).
   */
  record(input: RecordRunInput): SailRun | null;
  /**
   * Lets the engine try a finished run's work again: a run that failed (a board restart strands runs as failed) or
   * was skipped. The run stays as history under a retired dedupe key (`retried:<id>:<key>`), so the automation no
   * longer sees it, and its attention flag is lifted. The next pass decides whether there is still work: switches,
   * pause and the limit on agents at once apply as usual.
   */
  retry(runId: string, actor: string): SailRun;
  /**
   * Lifts the needs-attention flag the user has dealt with, without redoing anything: the run stays as it was (failed
   * or skipped, dedupe key kept), so the engine doesn't act on it again. Covers every flagged run of the task, so an
   * older flag doesn't surface in its place. Only a flagged run on a task, whose flag still stands, can be dismissed; dismissing again changes nothing.
   */
  dismiss(runId: string, actor: string): SailRun;
  /** queued → running. */
  start(runId: string): SailRun;
  /** Runner details on a run in flight. */
  update(runId: string, patch: RunPatch): SailRun;
  /** Ends a run with the action's result, logging it on the task. */
  finish(runId: string, result: ActionResult): SailRun;
  /**
   * The runs deferred for a host's API rate limit (`rate_limited`, RateLimitDeferralOutput): each whose `retryAt` has
   * come is retired as by `retry` (unflagged), so the engine does its work again. Returns the hosts the rest still
   * hold, each with the latest `retryAt` among its runs.
   */
  releaseRateLimited(now: Date): Map<string, string>;
  /**
   * Records that a run's job was given up on because `machineId` couldn't be reached, so that once it is reached
   * again how the job really ended can be read there (fleet.md#a-machine-that-couldnt-be-reached).
   */
  markUnreachable(runId: string, machineId: string): void;
  /**
   * The runs given up on because `machineId` couldn't be reached that can still be corrected: failed, and neither
   * retried nor made history by a later run of the same work since. A marked run past correcting loses its mark.
   */
  unreachableOn(machineId: string): SailRun[];
  /** Takes the mark `markUnreachable` set off a run whose job can no longer say how it ended. */
  clearUnreachable(runId: string): void;
  /**
   * Rewrites a run failed because its machine couldn't be reached with how its job really ended, read from that
   * machine once it could be: status, summary, error and what the runner recorded. The flag goes unless the real
   * outcome raises it, and with a success its inbox entry is marked read and an auto-pause this run caused is lifted.
   * One activity line on the task says so; nothing new is notified. Returns the run as it now stands.
   */
  correctOutcome(runId: string, result: ActionResult, machineName: string): SailRun;
  /**
   * On a runner: keeps a run its board started and sent here, under the board's id, as running. It is the board's run:
   * nothing here logs it on the task, flags it or notifies anyone, since the board does when it ends. Kept so the
   * runner counts it as in flight, finds its session, and cleans up its worktree later.
   */
  adopt(run: SailRun, projectId: string | null, forTask?: string, fence?: number): SailRun;
  /** On a runner: the task's count an adopted run was sent with (`adopt`'s `fence`); null when it had none. */
  adoptedFence(runId: string): number | null;
  /** On a runner: the runs its board sent here for a task it has no row of (`adopt`'s `forTask`). */
  adoptedForTask(taskId: string): SailRun[];
  /** On a runner: a run its board sent here (see `adopt`), by the board's id; null when it never came. */
  adopted(runId: string): SailRun | null;
  /** Ends an adopted run, as quietly as it was kept. */
  settle(runId: string, status: "succeeded" | "failed", patch: RunPatch & { error?: string | null }): void;
  /**
   * Ends the runs a restart left queued or running as failed. A Review PRs or Fix PRs run is retried once, as by
   * `retry` (its key retired, no flag), so the engine redoes the work; a run whose work a restart already cut short
   * is flagged instead, which stops a loop when the run itself restarts the board. Any other run is flagged, since
   * redoing it could launch an agent twice.
   *
   * A run that was going on a machine (its task held there) is left running instead, saying so, and returned in
   * `reattach`: its job may still be going there, and the board reads it again (remoteWork.reattach).
   */
  recover(): SailRecovery;
  /**
   * Ends a run `recover` left running for re-attaching, whose machine says it never got it: nothing ran, so its key
   * is retired as by `retry` (no flag) and the engine does the work again; unless a restart already cut the same work
   * short, when it is flagged as a stranded run is. Returns the run as it ended.
   */
  retireUnstarted(runId: string): SailRun;
  /**
   * Asks for a run of an automation in a project now (Orchestrate's Run now), publishing sail.changed so the
   * engine looks at once. The automation's `check` turns it into a candidate and clears it. Kept in memory: a restart
   * drops it. Returns when it was asked for; asking again while one is waiting keeps the first.
   */
  requestRun(automation: string, projectId: string): string;
  /** When a run was asked for and not yet cleared; null when none is waiting or it is older than RUN_REQUEST_TTL_MS. */
  runRequest(automation: string, projectId: string): string | null;
  clearRunRequest(automation: string, projectId: string): void;
}

/** What `recover` did with the runs a restart left going. */
export interface SailRecovery {
  /** How many it ended. */
  ended: number;
  /** The runs left running for the board to re-attach to on the machine that holds their task. */
  reattach: Array<{ run: SailRun; machineId: string }>;
}

const RUN_LIMIT = 50;

/** Why a hand delete leaves this run alone, if it does (see `SailService.deleteRuns`). */
function keptReason(run: RunDeleteFacts, now: number): SailKeptReason | null {
  if (SAIL_ACTIVE_STATUSES.includes(run.status)) return "active";
  // The worktree cleanup finds a run's worktree through its row, so the row stays while the folder does. A machine's
  // worktree is on that machine, not here: the row is what Cortex sends it to clean up once it lets the task go.
  if (run.worktreePath && run.machineId) {
    if (run.heldTask) return "machine_worktree";
  } else if (run.worktreePath && existsSync(run.worktreePath)) return "worktree";
  if (run.openTask) return "open_task";
  // These key their runs by the task's own state, so a deleted run lets them act on it again: Auto-archive on a task
  // someone unarchived, a custom trigger that still holds. (Other automations' keys follow a PR head, a slot or a
  // cursor that has moved on, or sit on tasks that are open while they matter.)
  if (run.taskId && (run.automation === SAIL_AUTO_ARCHIVE || run.automation.startsWith(CUSTOM_AUTOMATION_PREFIX))) {
    return "task_key";
  }
  if (run.latestAnswer) return "latest_answer";
  if (now - Date.parse(run.createdAt) < RUN_DELETE_MIN_AGE_MS) return "recent";
  return null;
}
/** How long a Run now request waits for the engine before it is dropped. */
export const RUN_REQUEST_TTL_MS = 60 * 60_000;

/** The automations whose run a restart cut short is retried once (see `recover`). */
const RETRIED_AFTER_RESTART: ReadonlySet<string> = new Set([SAIL_REVIEW_PRS, SAIL_FIX_PRS]);

/**
 * A machine's Sail limits as a board sees them (for every board, once its machines are the server's). `limits` are all of
 * them: those `set` for the machine, and the board's for the rest.
 */
export interface MachineLimits {
  limits: SailLimits;
  /** Those that are the machine's own; null for none. */
  set: OwnSailLimits | null;
  /** Whether any is its own. */
  own: boolean;
  /** The machine works for several boards, so `limits` hold for all of them together. */
  shared: boolean;
}

/** Whether a run records a check script that failed, retried since or not. */
const isFailedCheck = (run: Pick<SailRun, "dedupeKey">): boolean =>
  unretiredKey(run.dedupeKey).startsWith(CHECK_FAILED_KEY_PREFIX);

/** What the inbox entries about an automation pausing itself in a project have their dedupe keys start with. */
const pauseKey = (automation: string, projectId: string) => `sail-paused:${automation}:${projectId}:`;

/** Where the user resumes one, as the app names it. */
const AUTOMATIONS_PAGE = "Settings → Sail → Automations";

export function createSailService(
  core: Core,
  deps: {
    /** The catalogue, read on every call: custom automations come and go. */
    automations: () => readonly Automation[];
    /** False in the cloud, where an automation that only sometimes uses an agent has to do without. */
    agents?: boolean;
    agentsElsewhere?: () => number;
    /** On a runner with several boards' stores: what the other stores use of the machine. */
    othersOnMachine?: (at: Date) => OthersOnMachine;
    /** On a server with several boards: what the other boards have taken of a machine they share. */
    otherBoardsOn?: (machineId: string, at: Date) => OthersOnMachine;
    /** On a server with several boards: the others that run, by name. */
    others?: () => Array<{ name: string; sail: Pick<SailService, "ownOn"> }>;
    notifications: NotificationsService;
    /**
     * An automation just started applying to these projects: its switch went on for them, or Pause Sail was lifted.
     * For automations that keep their own schedule and must not catch up on what passed meanwhile.
     */
    onEnabled?: (automation: string, projectIds: readonly string[]) => void;
    /** The same for epics with a setting of their own, when the automation turned on for their tasks. */
    onEpicEnabled?: (automation: string, epicIds: readonly string[]) => void;
    /** The user switched an automation on, in any scope. */
    onSwitchedOn?: (automation: string) => void;
    /**
     * These epics just got a setting of their own, so their tasks stop following the project's switch. Called before
     * onEpicEnabled, so an epic that was on through its project can carry over the project's state.
     */
    onEpicOwnSetting?: (automation: string, epicIds: readonly string[]) => void;
    /** Planned tasks in these projects, for Start planned's hint about tasks nobody flagged. */
    plannedTasks?: (projectIds: readonly string[]) => readonly TaskSummary[];
    /**
     * On a runner: one of its own runs was written (made, started, updated, ended), inside the write, so the board
     * gets it through the log. Not called for a run the board sent here (`adopt`): the board has that one.
     */
    runWritten?: (run: SailRun) => void;
    /**
     * Whether failures in a row pause an automation here. A runner leaves it to its board, which counts the runs it
     * replays and sends the pause back with its settings, so there is one place the user resumes it.
     */
    autoPause?: boolean;
    /** The board's services, for an automation's `retryRefusal` that reads beyond the runs (Task sessions). */
    services?: () => Services;
    /** On a server with several boards, once its machines are its own (ADR 0038): their limits, for every board. */
    sharedLimits?: {
      ready(): boolean;
      of(machineId: string): {
        set: OwnSailLimits | null;
        defaults: SailLimits | null;
      } | null;
      setTotals(machineId: string, limits: OwnSailLimits | null): void;
    };
  },
): SailService {
  const { repos } = core;
  /** Run now requests by `automation:projectId`, with when they were made. */
  const requests = new Map<string, string>();
  const requestKey = (automation: string, projectId: string) => `${automation}:${projectId}`;
  const runRequest = (automation: string, projectId: string): string | null => {
    const key = requestKey(automation, projectId);
    const at = requests.get(key);
    if (!at) return null;
    // A request the engine couldn't act on for this long (no free slot all that time) is dropped rather than started
    // out of the blue later.
    if (Date.now() - new Date(at).getTime() > RUN_REQUEST_TTL_MS) {
      requests.delete(key);
      return null;
    }
    return at;
  };
  const find = (key: string) => deps.automations().find((a) => a.key === key);
  const titleOf = (key: string) => automationTitleOf(deps.automations(), key);

  const epicScoped = (a: Pick<Automation, "epicScope">) => a.epicScope ?? true;

  // Built-in parts (Task sessions) never change, and no custom automation is one, so the map is made once.
  let partsOf: ReadonlyMap<string, string> | null = null;
  /** The key whose settings an automation goes by: its own, or for a part (`partOf`) the automation it is part of. */
  const switchKey = (key: string): string => {
    partsOf ??= new Map(deps.automations().flatMap((a) => (a.partOf ? [[a.key, a.partOf] as const] : [])));
    return partsOf.get(key) ?? key;
  };

  const automationOf = (key: string): Automation => {
    const automation = find(key);
    if (!automation) throw new AppError("NOT_FOUND", `No automation ${key}`);
    return automation;
  };

  /** In the cloud, a run asked for of an automation that needs a runner would wait for one unseen. */
  const assertRunsHere = (key: string): void => {
    const automation = find(key);
    if (automation?.needsRunner) throw new AppError("NEEDS_RUNNER", automation.blocked!);
  };

  const runOf = (id: string): SailRun => {
    const run = repos.sailRuns.get(id);
    if (!run) throw new AppError("NOT_FOUND", `Sail run ${id} not found`);
    return run;
  };

  /** Checks the scope exists and returns its id as stored (null for the board). An epic must be one in `projectId`. */
  const checkScope = (kind: SailScopeKind, id: string | null, projectId?: string): string | null => {
    if (kind === "board") {
      if (id) throw new AppError("VALIDATION", "The board scope has no id");
      return null;
    }
    if (kind === "epic") {
      const epic = id ? repos.tasks.get(id) : undefined;
      if (!epic || epic.kind !== "epic" || epic.projectId !== projectId) {
        throw new AppError("NOT_FOUND", `Epic ${id ?? ""} not found in this project`);
      }
      return epic.id;
    }
    if (!id || !repos.projects.get(id)) throw new AppError("NOT_FOUND", `Project ${id ?? ""} not found`);
    return id;
  };

  /** Whether an epic is a scope for its tasks: one in the project, and not archived. */
  const countsAsScope = (epicId: string | null | undefined, projectId: string | null): epicId is string => {
    if (!epicId || projectId === null) return false;
    const epic = repos.tasks.get(epicId);
    return epic?.kind === "epic" && epic.projectId === projectId && epic.archivedAt === null;
  };

  /** Settings from least to most specific scope for a project (or just the board), and for an epic in it. */
  const chainFor = (
    all: readonly SailSetting[],
    key: string,
    projectId: string | null,
    epicId: string | null = null,
  ) => {
    const automation = switchKey(key);
    const at = (kind: SailScopeKind, id: string) =>
      all.find((s) => s.scopeKind === kind && s.scopeId === id && s.automation === automation);
    return [
      all.find((s) => s.scopeKind === "board" && s.automation === automation),
      projectId === null ? undefined : at("project", projectId),
      epicId === null ? undefined : at("epic", epicId),
    ];
  };

  /** The automation's defaults with the board's agent defaults laid over them: what applies where no scope sets a key. */
  const defaultsOf = (automation: Automation, board = loadSailEngine(repos).agentDefaults): AutomationConfig => ({
    ...automation.defaults,
    ...agentDefaultsFor(automation, board),
  });

  const parseConfig = (automation: Automation, config: AutomationConfig, defaults = defaultsOf(automation)) =>
    automation.schema.safeParse({ ...defaults, ...config });

  const entries = (kind: SailScopeKind, id: string | null, projectId?: string): SailScopeEntry[] => {
    const all = repos.sailSettings.all();
    const board = loadSailEngine(repos).agentDefaults;
    return deps
      .automations()
      .filter((automation) => !automation.partOf && (kind !== "epic" || epicScoped(automation)))
      .map((automation) => {
        const own = all.find((s) => s.scopeKind === kind && s.scopeId === id && s.automation === automation.key);
        const resolved = resolveSail(
          chainFor(all, automation.key, kind === "board" ? null : (projectId ?? id), kind === "epic" ? id : null),
        );
        const defaults = defaultsOf(automation, board);
        const parsed = parseConfig(automation, resolved.config, defaults);
        return {
          automation: automation.key,
          mode: own?.mode ?? "inherit",
          config: own?.config ?? {},
          lastOnMode: own?.lastOnMode ?? null,
          enabled: resolved.enabled,
          preview: resolved.preview,
          source: resolved.source,
          effectiveConfig: parsed.success ? parsed.data : { ...defaults, ...resolved.config },
        };
      });
  };

  /**
   * Epics with a setting of their own for the automation (any mode, or config), that count as a scope. A row kept only
   * to remember its last on-mode (Inherit, no config) is no setting: the epic follows its project.
   */
  const epicsWithOwnSetting = (
    automation: Pick<Automation, "key" | "epicScope">,
    all: readonly SailSetting[] = repos.sailSettings.all(),
  ): string[] => {
    if (!epicScoped(automation)) return [];
    return all
      .filter((s) => s.scopeKind === "epic" && s.automation === automation.key)
      .filter((s) => s.mode !== "inherit" || Object.keys(s.config).length > 0)
      .map((s) => repos.tasks.get(s.scopeId!))
      .filter((epic) => epic && countsAsScope(epic.id, epic.projectId))
      .map((epic) => epic!.id);
  };

  const ownOn = (): Map<string, { preview: boolean }> => {
    const on = new Map<string, { preview: boolean }>();
    const own = repos.sailSettings.all().filter((s) => s.scopeKind !== "board");
    // Those on for real first: the first that counts then says it for its automation. This is read after every write
    // (`tellOwnSwitches`), so it looks up no more projects than that takes.
    const rows = [...own.filter((s) => s.mode === "on"), ...own.filter((s) => s.mode === "preview")];
    if (rows.length === 0) return on;
    const all = deps.automations();
    for (const s of rows) {
      if (on.has(s.automation)) continue;
      const automation = all.find((a) => a.key === s.automation);
      if (!automation || automation.partOf) continue;
      const epic = s.scopeKind === "epic" ? repos.tasks.get(s.scopeId!) : null;
      if (s.scopeKind === "epic" && !(epic && epicScoped(automation) && countsAsScope(epic.id, epic.projectId)))
        continue;
      const project = repos.projects.get(epic ? epic.projectId : s.scopeId!);
      if (!project || project.archivedAt !== null) continue;
      on.set(s.automation, { preview: s.mode === "preview" });
    }
    return on;
  };

  const elsewhere = (): SailElsewhere[] =>
    (deps.others?.() ?? []).flatMap(({ name, sail }) =>
      [...sail.ownOn()].map(([automation, { preview }]) => ({ automation, board: name, preview })),
    );

  /** Whether the automation is on (in Preview too) and live for each of these epics' tasks, as the engine resolves it. */
  const epicStates = (
    automation: Automation,
    epicIds: Iterable<string>,
    all: readonly SailSetting[] = repos.sailSettings.all(),
  ): Map<string, { on: boolean; live: boolean }> => {
    const states = new Map<string, { on: boolean; live: boolean }>();
    for (const epicId of epicIds) {
      const epic = repos.tasks.get(epicId);
      if (!epic || !countsAsScope(epic.id, epic.projectId)) continue;
      const resolved = resolveSail(chainFor(all, automation.key, epic.projectId, epic.id));
      states.set(epicId, { on: resolved.enabled, live: resolved.enabled && !resolved.preview });
    }
    return states;
  };

  /**
   * The projects an automation is on for (in Preview too), with the board's setting and any project's own taken into
   * account; with `live`, only those where it runs for real.
   */
  const enabledProjects = (
    key: string,
    live = false,
    all: readonly SailSetting[] = repos.sailSettings.all(),
  ): string[] => {
    const always = find(key)?.alwaysOn === true;
    return repos.projects
      .list()
      .filter((p) => {
        if (always) return true;
        const resolved = resolveSail(chainFor(all, key, p.id));
        return resolved.enabled && (!live || !resolved.preview);
      })
      .map((p) => p.id);
  };

  /**
   * The automation's switches went from `before` to what they are now: what that switched on in this board starts from
   * now, and what it switched off drops its Run now requests. `epicId` is the epic whose own switch was written.
   */
  const startWhereSwitchedOn = (
    automation: Automation,
    before: readonly SailSetting[],
    epicId: string | null = null,
  ): void => {
    const { key } = automation;
    const wasOn = new Set(enabledProjects(key, false, before));
    const wasLive = new Set(enabledProjects(key, true, before));
    // Epics with their own setting follow it rather than the project, so their switching on is tracked apart.
    const hadOwn = new Set(epicsWithOwnSetting(automation, before));
    const watched = new Set([...hadOwn, ...(epicId ? [epicId] : [])]);
    const epicsWere = epicStates(automation, watched, before);
    const enabledNow = new Set(enabledProjects(key));
    // Run now requests where the automation just went off are dropped, not kept for when it's back on.
    for (const projectId of wasOn) if (!enabledNow.has(projectId)) requests.delete(requestKey(key, projectId));
    // Going from Preview to On starts it too: what Preview only recorded isn't caught up on.
    const liveNow = new Set(enabledProjects(key, true));
    const projects = [...enabledNow].filter((id) => !wasOn.has(id) || (liveNow.has(id) && !wasLive.has(id)));
    if (projects.length > 0) deps.onEnabled?.(key, projects);
    const gainedOwn = epicsWithOwnSetting(automation).filter((id) => !hadOwn.has(id));
    if (gainedOwn.length > 0) deps.onEpicOwnSetting?.(key, gainedOwn);
    const epics = [...epicStates(automation, watched)]
      .filter(([id, now]) => {
        const was = epicsWere.get(id);
        return (now.on && !was?.on) || (now.live && !was?.live);
      })
      .map(([id]) => id);
    if (epics.length > 0) deps.onEpicEnabled?.(key, epics);
  };

  /** Everything that is on in this board goes on from now, not from what passed while it stood still. */
  const startAfresh = (): void => {
    for (const a of deps.automations()) {
      deps.onEnabled?.(a.key, enabledProjects(a.key));
      const epics = [...epicStates(a, epicsWithOwnSetting(a))].filter(([, state]) => state.on).map(([id]) => id);
      if (epics.length > 0) deps.onEpicEnabled?.(a.key, epics);
    }
  };

  const logRun = (fx: Effects, run: SailRun) => {
    if (!run.taskId) return;
    fx.log(run.taskId, SAIL_ACTOR, "sail_run", {
      runId: run.id,
      automation: run.automation,
      title: titleOf(run.automation),
      status: run.status,
      summary: run.summary,
      ...(run.dryRun ? { dryRun: true } : {}),
      ...(run.error ? { error: run.error } : {}),
    });
  };

  /** A real run that failed, or that ended asking for the user, goes to the inbox once. */
  const notifyEnded = (run: SailRun) => {
    if (run.dryRun || (run.status !== "failed" && !run.needsAttention)) return;
    const task = run.taskId ? repos.tasks.get(run.taskId) : null;
    const title = titleOf(run.automation);
    deps.notifications.notify({
      kind: "sail_failed",
      taskId: run.taskId,
      title: run.status === "failed" ? `${title} failed` : `${title} needs you`,
      body: [task ? `${taskLabel(task)} ${task.title}` : null, run.error ?? run.summary].filter(Boolean).join("\n"),
      dedupeKey: `sail:${run.id}`,
    });
  };

  /** The runs on the same task (or, without one, in the same project), newest first. */
  const runsAround = (run: SailRun): SailRun[] =>
    run.taskId
      ? repos.sailRuns.forTask(run.taskId, 500)
      : run.projectId
        ? repos.sailRuns.forProject(run.projectId, 500)
        : [];

  const retiredKey = (run: SailRun) => `${RETRIED_PREFIX}${run.id}:${run.dedupeKey}`;

  /** Whether a restart already cut short an earlier run of the same work (same automation and key). */
  const restartedBefore = (run: SailRun): boolean =>
    runsAround(run).some(
      (o) =>
        o.automation === run.automation &&
        !o.dryRun &&
        isRetried(o.dedupeKey) &&
        unretiredKey(o.dedupeKey) === run.dedupeKey &&
        (o.error ?? "").startsWith(BOARD_RESTARTED_ERROR),
    );

  /** Tells a runner's log about one of its own runs, inside the write that changed it. */
  const written = (run: SailRun) => {
    if (!run.dedupeKey.startsWith(ADOPTED_PREFIX)) deps.runWritten?.(run);
  };

  /** Fails a run a restart cut short with its key retired as by `retry`, unflagged, so the engine does it again. */
  const retireRestarted = (fx: Effects, run: SailRun, error: string, at: string): SailRun => {
    const retired: SailRun = {
      ...run,
      status: "failed",
      error,
      dedupeKey: retiredKey(run),
      needsAttention: false,
      finishedAt: at,
      updatedAt: at,
    };
    repos.sailRuns.update(retired);
    written(retired);
    if (run.taskId) {
      fx.log(run.taskId, SAIL_ACTOR, "sail_run", {
        runId: run.id,
        automation: run.automation,
        title: titleOf(run.automation),
        status: "retried",
        reason: "restart",
        summary: run.summary,
      });
    }
    return retired;
  };

  const save = (run: SailRun, opts: { log?: boolean } = {}): SailRun => {
    core.write((fx) => {
      repos.sailRuns.update(run);
      written(run);
      if (opts.log) logRun(fx, run);
      // The card's attention reason may change with the run.
      else if (run.taskId) fx.task(run.taskId);
      if (run.finishedAt) notifyEnded(run);
      fx.sail();
    });
    return run;
  };

  const runsOn = (run: SailRun, machineId: string): boolean =>
    run.machine?.id === machineId || run.sentTo?.id === machineId || repos.sailRuns.ranOn(run.id) === machineId;

  const workedOn = (run: Pick<SailRun, "machine" | "sentTo" | "taskId">): string | null =>
    run.machine?.id ??
    run.sentTo?.id ??
    // A runner holds no task, so this is Cortex's answer.
    (run.taskId ? (repos.holds.get(run.taskId)?.machineId ?? null) : null);

  /** Where the run went, or null for one this server makes itself, on a held task too (a merge, say). */
  const wentTo = (run: SailRun): string | null =>
    run.machine?.id ??
    run.sentTo?.id ??
    repos.sailRuns.ranOn(run.id) ??
    // Its command or script runs where its task is, and nothing records that.
    (customAutomationId(run.automation) === null ? null : workedOn(run));

  const agentsGoing = (agentAutomations: readonly string[], machineId: string | null = null): number => {
    const agents = new Set(agentAutomations);
    return repos.sailRuns.withStatus(SAIL_ACTIVE_STATUSES).filter(
      (r) =>
        // Each machine's limits count its own runs: one replayed from a machine, or sent to it, is that machine's. On
        // Cortex one of a task on a machine is that machine's too, by where the task is now, as the run goes on there;
        // its agent runs nowhere else, so Cortex's own limit leaves it out. What it started and spent goes by `ran_on_id` (startedSince),
        // which stays with the run once the task has left the machine.
        workedOn(r) === machineId &&
        !r.dryRun &&
        // A run a runner keeps for its board is an agent's, whatever automation sent it: the runner knows none of the
        // board's custom automations (`adopt`).
        (agents.has(r.automation) || r.dedupeKey.startsWith(ADOPTED_PREFIX)) &&
        !r.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX) &&
        !r.dedupeKey.startsWith(FIX_RESOLVE_KEY_PREFIX) &&
        !r.dedupeKey.startsWith(FIX_VERDICT_KEY_PREFIX) &&
        !r.dedupeKey.startsWith(CHECK_FAILED_KEY_PREFIX),
    ).length;
  };

  const usage = (agentAutomations: readonly string[], since: string, machineId: string | null = null) => ({
    // A run a runner keeps for its board is an agent's, whatever automation sent it (`adopt`).
    started: repos.sailRuns.startedSince(agentAutomations, since, [machineId], ADOPTED_PREFIX),
    spendUsd: repos.sailRuns.spendSince(since, [machineId]),
    active: agentsGoing(agentAutomations, machineId),
  });

  /** Whose pull requests, beyond the board's own, Review PRs reviews in a project; none while it is off there. */
  const othersReviewedIn = (projectId: string): string[] => {
    const reviewPrs = find(SAIL_REVIEW_PRS);
    if (!reviewPrs) return [];
    const resolved = resolveSail(chainFor(repos.sailSettings.all(), SAIL_REVIEW_PRS, projectId, null));
    const config = { ...reviewPrs.defaults, ...resolved.config };
    return resolved.enabled && config.otherPrs === true ? parseLogins(config.otherAuthors) : [];
  };

  /**
   * The Needs you list: failed runs whose flag still stands on their task (one per task, the latest), automations and
   * changes agents proposed, waiting for the user's yes, then automations that can't run as set up. Only a run on a task is flagged (and can be dismissed), so
   * a task-less failure (a scheduled agent's) shows on its automation's row instead.
   */
  const needsYou = (described: readonly SailAutomation[]): SailNeed[] => {
    const seen = new Set<string>();
    const failed = repos.sailRuns.standingFailures(50).flatMap((run): SailNeed[] => {
      const taskId = run.taskId!;
      if (seen.has(taskId)) return [];
      seen.add(taskId);
      const task = repos.tasks.get(taskId);
      if (!task || task.archivedAt) return [];
      return [
        {
          kind: "failed_run",
          run,
          title: titleOf(run.automation),
          task: `${taskLabel(task)} ${task.title}`,
        },
      ];
    });
    const asked = repos.sailCustom.all().flatMap((c): SailNeed[] =>
      c.proposal
        ? [
            {
              kind: "automation_request",
              automation: customAutomationKey(c.id),
              name: c.name,
              change: c.proposal.definition !== null,
              createdBy: c.proposal.by.name ?? "An agent",
              createdAt: c.proposal.at,
            },
          ]
        : [],
    );
    // One that waits for its first yes is blocked by that, which its row above says.
    const waiting = new Set(
      repos.sailCustom
        .all()
        .filter(awaitsFirstYes)
        .map((c) => customAutomationKey(c.id)),
    );
    // Nothing the user can set up unblocks one that needs a runner; its own row says why it is off.
    const setup = described.flatMap((a): SailNeed[] =>
      !waiting.has(a.key) && !find(a.key)?.needsRunner && a.blocked
        ? [{ kind: "setup", automation: a.key, title: a.title, reason: a.blocked }]
        : [],
    );
    // Other people's PRs Review PRs found clean that only the user can approve, while it still reviews them there: a row
    // left from before the source (or the author) was switched off would never be lifted by a poll.
    const stillReviewed = (projectId: string, author: string | null): boolean =>
      othersReviewedIn(projectId).includes(author ?? "");
    const approvals = repos.repoPrReviews
      .ready()
      .filter((r) => stillReviewed(r.projectId, r.author))
      .map((r): SailNeed => ({
        kind: "pr_approval",
        url: r.url,
        pr: `${r.repo}${taskLabel(r)}`,
        title: r.title,
        author: r.author,
        reason: r.reasonDetail ?? "ready for your approval",
        since: r.readySince!,
      }));
    return [...failed, ...approvals, ...asked, ...setup];
  };

  /** Local midnight `days` days before today's. */
  const dayStart = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  const localDate = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  /** An automation's week, and the real runs of it that acted, newest first. */
  const weekOf = (automation: string): { week: AutomationWeek; acted: WeekRun[] } => {
    const now = core.now();
    const days = Array.from({ length: AUTOMATION_WEEK_DAYS }, (_, i) => dayStart(now, AUTOMATION_WEEK_DAYS - 1 - i));
    const since = days[0]!.toISOString();
    const runs = repos.sailRuns.automationSince(automation, since);
    const real = runs.filter((r) => !r.dryRun);
    const acted = real.filter((r) => r.status !== "skipped");
    // Newest first, as the repo lists them.
    const gaveUpRuns = (budget: string) =>
      real.filter((r) => {
        const k = unretiredKey(r.dedupeKey);
        return k.startsWith(FIX_GAVE_UP_KEY_PREFIX) && k.endsWith(`:${budget}`);
      });
    const gaveUp = (budget: string) => new Set(gaveUpRuns(budget).map((r) => unretiredKey(r.dedupeKey))).size;
    const week = {
      automation,
      since,
      runs: acted.length,
      failed: acted.filter((r) => r.status === "failed").length,
      deferred: real.filter((r) => r.status === "skipped" && r.deferred !== null).length,
      spendUsd: real.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      wouldRun: runs.length - real.length,
      gaveUp: { review: gaveUp("review"), comments: gaveUp("comments") },
      lastGaveUp: { review: gaveUpRuns("review")[0]?.id ?? null, comments: gaveUpRuns("comments")[0]?.id ?? null },
      days: days.map((day, i) => {
        const end = days[i + 1]?.toISOString() ?? "\uffff";
        const start = day.toISOString();
        const inDay = acted.filter((r) => r.createdAt >= start && r.createdAt < end);
        return {
          date: localDate(day),
          runs: inDay.length,
          failed: inDay.filter((r) => r.status === "failed").length,
        };
      }),
      lastRuns: repos.sailRuns.latestFinishedOf(automation, AUTOMATION_WEEK_LAST_RUNS),
    };
    return { week, acted };
  };

  /** When the automation's setting last changed at the board, or at the board or the project when one is given. */
  const settingChangedAt = (automation: string, projectId?: string): string | null =>
    repos.sailSettings
      .all()
      .filter(
        (s) =>
          s.automation === automation &&
          (s.scopeKind === "board" ||
            (projectId !== undefined && s.scopeKind === "project" && s.scopeId === projectId)),
      )
      .map((s) => s.updatedAt)
      .sort()
      .at(-1) ?? null;

  /** Stored as a list of keys; one the board no longer has (a deleted custom automation) drops out here. */
  const improveOptIns = (): string[] => {
    const stored = repos.settings.get(SAIL_IMPROVE_KEY);
    const keys = new Set(Array.isArray(stored) ? stored.filter((v): v is string => typeof v === "string") : []);
    return deps
      .automations()
      .filter((a) => keys.has(a.key) && improvable(a))
      .map((a) => a.key);
  };

  const dismissedHints = (): string[] => {
    const stored = repos.settings.get(SAIL_DISMISSED_HINTS_KEY);
    return Array.isArray(stored) ? stored.filter((v): v is string => typeof v === "string") : [];
  };

  /** Every tuning hint the user hasn't dismissed, for each automation that is on somewhere. */
  const hints = (): SailHint[] => {
    const dismissed = new Set(dismissedHints());
    const all: SailHint[] = [];
    for (const automation of deps.automations()) {
      // A part's hints would point at settings it doesn't have.
      if (automation.partOf) continue;
      const projects = enabledProjects(automation.key);
      const board = resolveSail(chainFor(repos.sailSettings.all(), automation.key, null));
      if (projects.length === 0 && !board.enabled) continue;
      const parsed = parseConfig(automation, board.config);
      let planned: { flagged: number; unflagged: { id: string; number: number }[] } | undefined;
      if (automation.key === SAIL_START_PLANNED && deps.plannedTasks) {
        const ready = deps
          .plannedTasks(projects)
          .filter(
            (t) =>
              t.kind !== "epic" &&
              !t.manual &&
              t.archivedAt === null &&
              t.status === "planned" &&
              t.progress.total > 0 &&
              !t.blocked,
          );
        planned = {
          flagged: ready.filter((t) => t.sail === true).length,
          unflagged: ready.filter((t) => t.sail === null).map((t) => ({ id: t.id, number: t.number })),
        };
      }
      const { week, acted } = weekOf(automation.key);
      const changedAt = settingChangedAt(automation.key);
      const runsSinceConfigChange = acted.filter((r) => !changedAt || r.createdAt >= changedAt).length;
      all.push(
        ...automationHints({
          automation,
          week,
          runsSinceConfigChange,
          boardConfig: parsed.success ? parsed.data : automation.defaults,
          planned,
        }),
      );
    }
    return all.filter((h) => !dismissed.has(h.id));
  };

  const autoPaused = (): SailAutoPause[] =>
    repos.sailAutoPauses.paused().flatMap((p) => {
      const project = repos.projects.get(p.projectId);
      if (!project || !find(p.automation)) return [];
      return [
        {
          automation: p.automation,
          projectId: p.projectId,
          projectTitle: project.title,
          reason: p.reason ?? "",
          pausedAt: p.pausedAt!,
          resumeAt: p.resumeAt,
        },
      ];
    });

  /** The failures in a project that count towards a pause, newest first: failed checks only since one last passed. */
  const countedFailures = (automation: string, projectId: string): SailRun[] => {
    const state = repos.sailAutoPauses.get(automation, projectId);
    const passedAt = state?.checkPassedAt ?? "";
    return repos.sailRuns
      .failedSinceSuccess(automation, projectId, state?.countedFrom ?? null)
      .filter((run) => !isFailedCheck(run) || (run.finishedAt ?? "") > passedAt);
  };

  /**
   * After a real run in a project fails: when it is the automation's SAIL_AUTO_PAUSE_FAILURES-th failure there in
   * a row (since it was last resumed), pauses the automation in that project and tells the user. A pause that only
   * passing errors made lifts itself later (liftDuePauses).
   */
  const autoPauseAfter = (run: SailRun) => {
    if (deps.autoPause === false || run.dryRun || !run.projectId) return;
    // A part has no switch to resume it from; each failure is flagged on its task instead.
    if (find(run.automation)?.partOf) return;
    const { automation, projectId } = run;
    const current = repos.sailAutoPauses.get(automation, projectId);
    if (current?.pausedAt && !current.resumeAt) return;
    const streak = failureStreak(countedFailures(automation, projectId));
    const inARow = streak.count >= SAIL_AUTO_PAUSE_FAILURES;
    if (current?.pausedAt) {
      // A run that was still going when it paused for passing errors. Another one changes nothing; a lasting failure
      // means the pause must not lift itself, also when a success in between started the count again.
      const own = failureStreak([run]);
      const lasting = own.count > 0 && !own.passing && (run.finishedAt ?? "") >= current.pausedAt;
      if (!lasting && (!inARow || streak.passing)) return;
    } else if (!inARow) return;
    const project = repos.projects.get(projectId);
    if (!project) return;
    const at = core.stamp();
    const resumeAt =
      !current?.pausedAt && streak.passing
        ? new Date(Date.parse(at) + SAIL_PASSING_PAUSE_MINUTES * 60_000).toISOString()
        : null;
    const reason = inARow ? autoPauseReason(streak.count, streak.last) : latePauseReason(run.error);
    core.write((fx) => {
      repos.sailAutoPauses.pause(automation, projectId, { at, reason, runId: run.id, resumeAt });
      deps.notifications.resolve({ keyPrefix: pauseKey(automation, projectId) });
      fx.sail();
    });
    deps.notifications.notify({
      kind: "sail_failed",
      taskId: null,
      title: `${titleOf(automation)} paused in ${project.title}`,
      body: `${reason}\n${
        resumeAt
          ? `It resumes there by itself after ${SAIL_PASSING_PAUSE_MINUTES} minutes, or sooner if you resume it in ${AUTOMATIONS_PAGE}.`
          : `It stays paused there until you resume it in ${AUTOMATIONS_PAGE}.`
      }`,
      dedupeKey: `${pauseKey(automation, projectId)}${at}`,
    });
  };

  /** Lifts a pause and counts failures from now; the caller tells `onEnabled` once it is written. */
  const liftPause = (automation: string, projectId: string) =>
    core.write((fx) => {
      repos.sailAutoPauses.resume(automation, projectId, core.stamp());
      deps.notifications.resolve({ keyPrefix: pauseKey(automation, projectId) });
      fx.sail();
    });

  const machineLimitsOf = (machineId: string): MachineLimits => {
    if (!repos.fleet.get(machineId)) throw new AppError("NOT_FOUND", `Machine ${machineId} not found`);
    const shared = deps.sharedLimits?.ready() ? deps.sharedLimits.of(machineId) : null;
    const set = shared ? shared.set : repos.fleet.sailLimits(machineId);
    const limits = { ...(shared?.defaults ?? limitsOf(loadSailEngine(repos))), ...set };
    return { limits, set, own: set !== null, shared: shared !== null };
  };

  const cloudMachineConfig = (machineId: string): ReturnType<SailService["machineConfig"]> => {
    const limits = machineLimitsOf(machineId);
    return {
      paused: loadSailStatus(repos).paused,
      engine: { ...loadSailEngine(repos), ...limits.limits },
      ...(limits.shared ? { machineTotals: limits.limits } : {}),
      approvals: repos.gated(),
    };
  };

  const resolveAutomation: SailService["resolve"] = (automation, projectId, epicId = null) => {
    const epic = epicScoped(automation) && countsAsScope(epicId, projectId) ? epicId : null;
    const chain = chainFor(repos.sailSettings.all(), automation.key, projectId, epic);
    const resolved = resolveSail(chain);
    const parsed = parseConfig(automation, resolved.config);
    return {
      enabled: automation.alwaysOn ? true : resolved.enabled,
      preview: automation.alwaysOn ? false : resolved.preview,
      source: resolved.source,
      config: parsed.success ? parsed.data : null,
      configSource: Object.fromEntries(
        chain.flatMap((s) => (s ? Object.keys(s.config).map((key) => [key, s.scopeKind]) : [])),
      ),
    };
  };

  return {
    overview: () => {
      const engine = loadSailEngine(repos);
      const optedIn = new Set(improveOptIns());
      const automations = deps
        .automations()
        .filter((automation) => !automation.partOf)
        .map((automation) =>
          describeAutomation(automation, defaultsOf(automation, engine.agentDefaults), optedIn.has(automation.key)),
        );
      const parts = deps
        .automations()
        .flatMap((a) =>
          a.partOf ? [{ key: a.key, title: a.title, description: a.description, partOf: a.partOf }] : [],
        );
      const agents = deps
        .automations()
        .filter((a) => a.needsAgent)
        .map((a) => a.key);
      // Cortex starts none itself, so what it says of today is what its machines did (a runner has none).
      const everywhere = [null, ...repos.fleet.all().map((m) => m.id)];
      const startedToday = startOfDay(core.now());
      return {
        paused: loadSailStatus(repos).paused,
        engine,
        automations,
        parts,
        today: {
          agentRuns: repos.sailRuns.startedSince(agents, startedToday, everywhere, ADOPTED_PREFIX),
          spendUsd: repos.sailRuns.spendSince(startedToday, everywhere),
        },
        needsYou: needsYou(automations),
        autoPaused: autoPaused(),
        elsewhere: elsewhere(),
        hints: hints(),
        lastRuns: repos.sailRuns.latestFinished(),
        previewRuns: repos.sailRuns.dryRunCountsSince(new Date(core.now().getTime() - PREVIEW_WINDOW_MS).toISOString()),
      };
    },
    status: () => loadSailStatus(repos),
    activeCount: () => repos.sailRuns.countWithStatus(SAIL_ACTIVE_STATUSES),
    automations: () => deps.automations(),
    engine: () => loadSailEngine(repos),

    runsAgents: () => deps.agents !== false,
    agentsElsewhere: () => deps.agentsElsewhere?.() ?? 0,
    machineShare(at) {
      if (!deps.othersOnMachine) return null;
      const totals = SailLimitsSchema.safeParse(repos.settings.get(SAIL_MACHINE_TOTALS_KEY)).data;
      return totals ? { totals, ...deps.othersOnMachine(at) } : null;
    },
    machineShareOn(machineId, at) {
      if (!deps.otherBoardsOn) return null;
      const limits = machineLimitsOf(machineId);
      return limits.shared ? { totals: limits.limits, ...deps.otherBoardsOn(machineId, at) } : null;
    },
    updateEngine(input) {
      const current = loadSailEngine(repos);
      const next = SailEngineSettings.safeParse({
        ...current,
        ...input,
        agentDefaults: { ...current.agentDefaults, ...input.agentDefaults },
      });
      if (!next.success) throw new AppError("VALIDATION", "Invalid Sail settings", next.error.issues);
      core.write((fx) => {
        repos.settings.set(SAIL_ENGINE_KEY, next.data);
        fx.sail();
      });
      return next.data;
    },
    improveOptIns,
    setImprove(key, improve) {
      const automation = automationOf(key);
      if (!improvable(automation)) {
        throw new AppError("VALIDATION", `${automation.title} starts no agent, so there is nothing to improve`);
      }
      const kept = improveOptIns().filter((k) => k !== key);
      core.write((fx) => {
        repos.settings.set(SAIL_IMPROVE_KEY, improve ? [...kept, key] : kept);
        fx.sail();
      });
    },
    setPaused(paused) {
      const lifted = loadSailStatus(repos).paused && !paused;
      core.write((fx) => {
        repos.settings.set(SAIL_PAUSED_KEY, paused);
        fx.sail();
        if (lifted) startAfresh();
      });
      return loadSailStatus(repos);
    },
    switchedElsewhere(switched) {
      for (const [key, was] of switched) {
        const automation = find(key);
        if (!automation) continue;
        const others = repos.sailSettings.all().filter((s) => s.scopeKind !== "board" || s.automation !== key);
        startWhereSwitchedOn(automation, was ? [was, ...others] : others);
      }
    },
    startAfresh: () => core.write(startAfresh),
    scope(kind, id, projectId) {
      return entries(kind, checkScope(kind, id, projectId), projectId);
    },
    modes() {
      return repos.sailSettings
        .all()
        .filter((s) => s.mode !== "inherit")
        .map((s) => ({ scopeKind: s.scopeKind, scopeId: s.scopeId, automation: s.automation, mode: s.mode }));
    },
    ownOn,
    elsewhere,
    refusedSetting(key, config) {
      const parsed = parseConfig(automationOf(key), config);
      return parsed.success ? null : String(parsed.error.issues[0]?.path[0] ?? "");
    },
    setScope(kind, id, key, input, projectId) {
      const scopeId = checkScope(kind, id, projectId);
      const automation = automationOf(key);
      if (kind === "epic" && !epicScoped(automation)) {
        throw new AppError("VALIDATION", `${automation.title} doesn't apply to epics`);
      }
      if (automation.alwaysOn) throw new AppError("VALIDATION", `${automation.title} has no switch: its rules do`);
      if (automation.partOf) {
        throw new AppError(
          "VALIDATION",
          `${automation.title} is part of ${titleOf(automation.partOf)}: set that instead`,
        );
      }
      if (input.mode && isOnMode(input.mode) && automation.blocked) {
        throw new AppError(automation.needsRunner ? "NEEDS_RUNNER" : "VALIDATION", automation.blocked);
      }
      const own = repos.sailSettings.forScope(kind, scopeId).find((s) => s.automation === key);
      const mode = input.mode ?? own?.mode ?? "inherit";
      // Kept through Off and Inherit, so the switch can bring back the mode it was last on in.
      const lastOnMode = isOnMode(mode) ? mode : (own?.lastOnMode ?? null);
      const known = new Set(automation.fields.map((f) => f.key));
      const stored = own?.config ?? {};
      // A key the automation has since dropped (Unstick's `nudge`) may still be in the stored row, and the forms send
      // the whole config back. It is tolerated, and gone from what is saved; a key never stored is still an error.
      const unknown = Object.keys(input.config ?? {}).find((k) => !known.has(k) && !Object.hasOwn(stored, k));
      if (unknown) throw new AppError("VALIDATION", `${automation.title} has no setting ${unknown}`);
      const config = Object.fromEntries(Object.entries(input.config ?? stored).filter(([k]) => known.has(k)));
      const parsed = parseConfig(automation, config);
      if (!parsed.success) {
        throw new AppError("VALIDATION", `Invalid settings for ${automation.title}`, parsed.error.issues);
      }
      const before = repos.sailSettings.all();
      core.write((fx) => {
        if (mode === "inherit" && Object.keys(config).length === 0 && lastOnMode === null) {
          repos.sailSettings.delete(kind, scopeId, key);
        } else {
          repos.sailSettings.upsert({
            scopeKind: kind,
            scopeId,
            automation: key,
            mode,
            config,
            lastOnMode,
            updatedAt: core.stamp(),
          });
        }
        if (isOnMode(mode) && mode !== own?.mode) deps.onSwitchedOn?.(key);
        fx.sail();
        startWhereSwitchedOn(automation, before, kind === "epic" ? scopeId : null);
      });
      return entries(kind, scopeId, projectId);
    },
    resolve: resolveAutomation,
    chosenSkills(projectId) {
      return deps.automations().flatMap((automation) =>
        automation.fields.flatMap((field) => {
          if (field.kind !== "skill") return [];
          const config = resolveAutomation(automation, projectId).config;
          const chosen = ReviewSkillRef.safeParse(config?.[field.key]);
          return chosen.success && chosen.data.source !== "builtin"
            ? [{ automation, field: field.label, name: chosen.data.name }]
            : [];
        }),
      );
    },
    epicsWithOwnSetting: (automation) => new Set(epicsWithOwnSetting(automation)),
    projectsWithEpicOn(automation, live = false) {
      const projects = new Set<string>();
      if (!epicScoped(automation)) return projects;
      for (const s of repos.sailSettings.all()) {
        if (s.scopeKind !== "epic" || s.automation !== automation.key) continue;
        if (!(live ? s.mode === "on" : isOnMode(s.mode))) continue;
        const epic = repos.tasks.get(s.scopeId!);
        if (epic && countsAsScope(epic.id, epic.projectId)) projects.add(epic.projectId);
      }
      return projects;
    },
    run: runOf,
    runsForTask: (taskId, limit = RUN_LIMIT) => repos.sailRuns.forTask(taskId, limit),
    agentRunsForTask: (taskId) => repos.sailRuns.agentRunsForTask(taskId),
    runsForProject: (projectId, limit = RUN_LIMIT) => repos.sailRuns.forProject(projectId, limit),
    automationRunsForProject: (automation, projectId, limit = RUN_LIMIT) =>
      repos.sailRuns.forProjectAutomation(projectId, automation, limit),
    week(key) {
      automationOf(key);
      return weekOf(key).week;
    },
    dismissHint(id) {
      const kept = dismissedHints().filter((d) => d !== id);
      core.write((fx) => {
        repos.settings.set(SAIL_DISMISSED_HINTS_KEY, [...kept, id].slice(-DISMISSED_HINTS_MAX));
        fx.sail();
      });
    },
    isAutoPaused: (automation, projectId) => !!repos.sailAutoPauses.get(automation, projectId)?.pausedAt,
    checkPassed(automation, projectId) {
      if (!countedFailures(automation, projectId).some(isFailedCheck)) return;
      core.write(() => repos.sailAutoPauses.checkPassed(automation, projectId, core.stamp()));
    },
    resumeAutoPause(automation, projectId) {
      if (!repos.projects.get(projectId)) throw new AppError("NOT_FOUND", `Project ${projectId} not found`);
      if (!repos.sailAutoPauses.get(automation, projectId)?.pausedAt) {
        throw new AppError("CONFLICT", `${titleOf(automation)} isn't paused in this project`);
      }
      liftPause(automation, projectId);
      // Like lifting Pause Sail: what keeps its own schedule doesn't catch up on what passed while paused.
      deps.onEnabled?.(automation, [projectId]);
    },
    autoPausesIn: (projectId) => autoPaused().filter((p) => p.projectId === projectId),
    liftDuePauses(now) {
      let next: string | null = null;
      for (const { automation, projectId, resumeAt } of repos.sailAutoPauses.paused()) {
        if (!resumeAt) continue;
        if (Date.parse(resumeAt) > now.getTime()) {
          if (!next || resumeAt < next) next = resumeAt;
          continue;
        }
        liftPause(automation, projectId);
        deps.onEnabled?.(automation, [projectId]);
      }
      return next;
    },
    history({ cursor, limit = RUN_PAGE_DEFAULT, ...filter }) {
      const page = repos.sailRuns.history(filter, cursor, limit);
      if (page === "invalid") throw new AppError("VALIDATION", "Invalid cursor");
      return page;
    },
    deleteRuns({ ids, filter, preview = false }) {
      const weigh = (): { deletable: string[]; kept: Map<SailKeptReason, number> } => {
        const asked = ids ?? repos.sailRuns.idsMatching(filter!);
        const now = Date.now();
        const deletable: string[] = [];
        const kept = new Map<SailKeptReason, number>();
        for (const facts of repos.sailRuns.deleteFacts(asked)) {
          const reason = keptReason(facts, now);
          if (reason) kept.set(reason, (kept.get(reason) ?? 0) + 1);
          else deletable.push(facts.id);
        }
        return { deletable, kept };
      };
      const result = ({ kept }: ReturnType<typeof weigh>, deleted: number): DeleteSailRunsResult => ({
        preview,
        deleted,
        kept: [...kept.values()].reduce((sum, n) => sum + n, 0),
        keptReasons: SailKeptReason.options.flatMap((reason) =>
          kept.has(reason) ? [{ reason, count: kept.get(reason)! }] : [],
        ),
      });
      if (preview) {
        const weighed = weigh();
        return result(weighed, weighed.deletable.length);
      }
      // Weighed inside the write, so a run that starts between the preview and the confirm is still kept.
      return core.write((fx) => {
        const weighed = weigh();
        const deleted = repos.sailRuns.deleteIds(weighed.deletable);
        if (deleted > 0) fx.sail();
        return result(weighed, deleted);
      });
    },
    hasRun: (automation, dedupeKey, dryRun) => repos.sailRuns.exists(automation, dedupeKey, dryRun),
    lastHandover(automation, projectId, sentTo) {
      const parsed = ScheduledAgentRunOutput.safeParse(
        repos.sailRuns.lastScheduledAnswer(automation, projectId, sentTo ?? null)?.output,
      );
      return parsed.success && parsed.data.handover ? capHandover(parsed.data.handover) : null;
    },
    machinesThatRan: (projectId, automations, since) => repos.sailRuns.machinesSince(projectId, automations, since),
    onMachine: (machineId) => ({
      runs: (ids) => repos.sailRuns.onMachine(ids, machineId),
      attention: (taskIds) => repos.sailRuns.attentionFor(taskIds, machineId),
    }),
    runForSession: (sessionId, harness) => repos.sailRuns.forSession(sessionId, harness),
    settingChangedAt,
    finishedWithWorktree: () => repos.sailRuns.finishedWithWorktree(),
    usage,
    agentsGoing,
    workedOn,
    runningOnMachines: () =>
      repos.sailRuns.withStatus(["running"]).flatMap((run) => {
        const machineId = run.dryRun ? null : workedOn(run);
        return machineId === null ? [] : [{ machineId, sessionId: run.sessionId, threadUrl: run.threadUrl }];
      }),
    runningHere: (machineId) =>
      repos.sailRuns.withStatus(SAIL_ACTIVE_STATUSES).filter((run) => {
        const at = run.dryRun ? undefined : wentTo(run);
        return at === null || at === machineId;
      }),
    ranOnOf: (run) => run.sentTo?.id ?? repos.sailRuns.ranOn(run.id),

    ranOn(runId, machineId) {
      core.write(() => repos.sailRuns.setRanOn(runId, machineId));
    },
    record({ automation, candidate, dryRun, sentTo = null, ranOn = null, startsAgent = true }) {
      const at = core.stamp();
      const run: SailRun = {
        id: randomUUID(),
        automation,
        taskId: candidate.taskId ?? null,
        projectId: candidate.projectId ?? null,
        dedupeKey: candidate.dedupeKey,
        status: dryRun ? "skipped" : "queued",
        summary: dryRun ? `Would ${candidate.summary}` : candidate.summary,
        dryRun,
        runner: null,
        sessionId: null,
        threadUrl: null,
        worktreePath: null,
        costUsd: null,
        detail: dryRun ? (candidate.preview ?? null) : null,
        exitCode: null,
        error: null,
        deferred: null,
        needsAttention: false,
        dismissedAt: null,
        output: candidate.output ?? null,
        model: null,
        sentTo,
        createdAt: at,
        startedAt: null,
        finishedAt: dryRun ? at : null,
        updatedAt: at,
      };
      return core.write((fx) => {
        if (repos.sailRuns.exists(automation, candidate.dedupeKey, dryRun)) return null;
        repos.sailRuns.insert(run);
        if (ranOn && !dryRun) repos.sailRuns.setRanOn(run.id, ranOn);
        // What it starts as, which a later change to its automation doesn't change.
        if (!dryRun) repos.sailRuns.setStartsAgent(run.id, startsAgent);
        written(run);
        if (dryRun) logRun(fx, run);
        fx.sail();
        return run;
      });
    },
    retry(runId, actor) {
      const run = runOf(runId);
      assertRunsHere(run.automation);
      if (run.dryRun) throw new AppError("VALIDATION", "A dry run did nothing, so there is nothing to retry");
      if (isRetried(run.dedupeKey)) throw new AppError("CONFLICT", "This run has already been retried");
      if (run.status !== "failed" && run.status !== "skipped") {
        throw new AppError(
          "CONFLICT",
          run.status === "succeeded" ? "This run succeeded, so there is nothing to retry" : "This run is still going",
        );
      }
      const around = runsAround(run);
      if (isSupersededRun(run, around)) {
        throw new AppError("CONFLICT", "The automation has run again since, so this run's work is history");
      }
      const refusal = find(run.automation)?.retryRefusal?.(run, around, deps.services?.()) ?? null;
      if (refusal) throw new AppError("CONFLICT", refusal);
      const retired: SailRun = {
        ...run,
        dedupeKey: retiredKey(run),
        needsAttention: false,
        updatedAt: core.stamp(),
      };
      core.write((fx) => {
        repos.sailRuns.update(retired);
        if (run.taskId) {
          fx.log(run.taskId, actor, "sail_run", {
            runId: run.id,
            automation: run.automation,
            title: titleOf(run.automation),
            status: "retried",
            summary: run.summary,
          });
        }
        fx.sail();
      });
      return retired;
    },
    dismiss(runId, actor) {
      const run = runOf(runId);
      // Dismissing twice (a second tab, a double click) already did what was asked.
      if (run.dismissedAt) return run;
      if (!run.taskId || !run.needsAttention) throw new AppError("CONFLICT", "This run isn't flagged for attention");
      if (!repos.sailRuns.attentionFor([run.taskId]).has(run.taskId)) {
        throw new AppError("CONFLICT", "This run's flag no longer stands, so there is nothing to dismiss");
      }
      const at = core.stamp();
      core.write((fx) => {
        repos.sailRuns.dismissFlagged(run.taskId!, at);
        fx.log(run.taskId!, actor, "sail_run", {
          runId: run.id,
          automation: run.automation,
          title: titleOf(run.automation),
          status: "dismissed",
          summary: run.summary,
        });
        fx.sail();
      });
      return runOf(runId);
    },
    start(runId) {
      const run = runOf(runId);
      if (run.status !== "queued") throw new AppError("CONFLICT", `Run ${runId} is ${run.status}, not queued`);
      const at = core.stamp();
      // The folder it works from, as the project has it now: on a runner that is the checkout the user chose there.
      const projectId = run.projectId ?? (run.taskId ? (repos.tasks.get(run.taskId)?.projectId ?? null) : null);
      const checkoutPath = (projectId ? repos.projects.get(projectId)?.workspaceRoot : null) ?? null;
      return save({ ...run, status: "running", startedAt: at, updatedAt: at, checkoutPath }, { log: true });
    },
    update(runId, patch) {
      return save({ ...runOf(runId), ...patch, updatedAt: core.stamp() });
    },
    finish(runId, result) {
      const run = runOf(runId);
      const { status = "succeeded", summary, error, needsAttention, release, ...patch } = result;
      const at = core.stamp();
      const finished = save(
        {
          ...run,
          ...patch,
          ...(release ? { dedupeKey: retiredKey(run) } : {}),
          status,
          summary: summary ?? run.summary,
          error: error ?? null,
          // A flag the runner raised while the run went on (a replaced push guard) stands whatever the action says.
          needsAttention: Boolean(needsAttention) || run.needsAttention,
          finishedAt: at,
          updatedAt: at,
        },
        { log: true },
      );
      if (finished.status === "failed") autoPauseAfter(finished);
      return finished;
    },
    releaseRateLimited(now) {
      const held = new Map<string, string>();
      const due: SailRun[] = [];
      for (const run of repos.sailRuns.deferredBy("rate_limited")) {
        const parsed = RateLimitDeferralOutput.safeParse(run.output);
        // A run without a time to wait for (written by hand, or by another version) waits no longer.
        const retryAt = parsed.success ? Date.parse(parsed.data.retryAt) : NaN;
        if (!parsed.success || !(retryAt > now.getTime())) {
          due.push(run);
          continue;
        }
        const host = parsed.data.rateLimitedHost;
        const until = held.get(host);
        if (!until || Date.parse(until) < retryAt) held.set(host, parsed.data.retryAt);
      }
      if (due.length > 0) {
        const at = core.stamp();
        core.write((fx) => {
          for (const run of due) {
            const retired: SailRun = { ...run, dedupeKey: retiredKey(run), needsAttention: false, updatedAt: at };
            repos.sailRuns.update(retired);
            written(retired);
            if (run.taskId) {
              fx.log(run.taskId, SAIL_ACTOR, "sail_run", {
                runId: run.id,
                automation: run.automation,
                title: titleOf(run.automation),
                status: "retried",
                reason: "rate_limit",
                summary: run.summary,
              });
            }
          }
          fx.sail();
        });
      }
      return held;
    },
    markUnreachable(runId, machineId) {
      runOf(runId);
      repos.sailRuns.markUnreachable(runId, machineId);
    },
    unreachableOn(machineId) {
      return repos.sailRuns.unreachableOn(machineId).filter((run) => {
        if (!isRetried(run.dedupeKey) && !isSupersededRun(run, runsAround(run))) return true;
        // Tried again, or done again since: the run is history, which a late answer mustn't rewrite.
        repos.sailRuns.clearUnreachable(run.id);
        return false;
      });
    },
    clearUnreachable(runId) {
      repos.sailRuns.clearUnreachable(runId);
    },
    correctOutcome(runId, result, machineName) {
      const run = runOf(runId);
      if (run.status !== "failed") throw new AppError("CONFLICT", `Run ${runId} is ${run.status}, not failed`);
      const { status = "succeeded", summary, error, needsAttention, release: _release, ...patch } = result;
      const corrected: SailRun = {
        ...run,
        ...patch,
        status,
        summary: summary ?? run.summary,
        error: status === "failed" ? (error ?? run.error) : (error ?? null),
        // The flag was raised for an outcome that wasn't known; what is known now decides it.
        needsAttention: Boolean(needsAttention),
        updatedAt: core.stamp(),
      };
      let lifted: string | null = null;
      core.write((fx) => {
        repos.sailRuns.update(corrected);
        repos.sailRuns.clearUnreachable(run.id);
        written(corrected);
        if (run.taskId) {
          fx.log(run.taskId, SAIL_ACTOR, "sail_run", {
            runId: run.id,
            automation: run.automation,
            title: titleOf(run.automation),
            status: "corrected",
            outcome: corrected.status,
            machine: machineName,
            summary: corrected.summary,
            ...(corrected.error ? { error: corrected.error } : {}),
          });
          fx.task(run.taskId);
        }
        if (corrected.status !== "failed") {
          deps.notifications.resolve({ keyPrefix: `sail:${run.id}` });
          const pause = run.projectId ? repos.sailAutoPauses.get(run.automation, run.projectId) : null;
          // Only the pause this run's failure caused: another failure's stands, whatever this one turned out to be.
          if (pause?.pausedAt && pause.runId === run.id) {
            repos.sailAutoPauses.unpause(run.automation, pause.projectId);
            deps.notifications.resolve({ keyPrefix: pauseKey(run.automation, pause.projectId) });
            lifted = pause.projectId;
          }
        }
        fx.sail();
      });
      // As for a resume: what keeps its own schedule doesn't catch up on what passed while paused.
      if (lifted) deps.onEnabled?.(run.automation, [lifted]);
      return runOf(runId);
    },
    machineLimits: (machineId) => machineLimitsOf(machineId),
    hasRunsOn: (machineId) => repos.sailRuns.withStatus(SAIL_ACTIVE_STATUSES).some((r) => runsOn(r, machineId)),
    taskIdsRunningOn: (machineId) => [
      ...new Set(
        repos.sailRuns
          .withStatus(SAIL_ACTIVE_STATUSES)
          .filter((r) => r.taskId !== null && runsOn(r, machineId))
          .map((r) => r.taskId!),
      ),
    ],
    touch: () => core.write((fx) => fx.sail()),
    endMachineRuns(machineId, error, taskId) {
      const stranded = repos.sailRuns
        .withStatus(SAIL_ACTIVE_STATUSES)
        // Its own runs, replayed here, and those this board sent it as jobs (`sentTo`): neither goes on once it is gone.
        // The machine gone as a whole, a held task's run that went there (`ranOn`) too. Not when it only lost the task:
        // that run is still the machine's to stop with its give-up, and read again there after a restart (`recover`).
        .filter((r) =>
          taskId === undefined
            ? runsOn(r, machineId)
            : (r.machine?.id === machineId || r.sentTo?.id === machineId) && r.taskId === taskId,
        );
      if (stranded.length === 0) return 0;
      core.write((fx) => {
        const at = core.stamp();
        for (const run of stranded) {
          const failed: SailRun = {
            ...run,
            status: "failed",
            error,
            needsAttention: run.taskId !== null && taskId === undefined,
            finishedAt: at,
            updatedAt: at,
          };
          repos.sailRuns.update(failed);
          logRun(fx, failed);
          if (taskId === undefined) notifyEnded(failed);
        }
        fx.sail();
      });
      return stranded.length;
    },
    setMachineLimits(machineId, input) {
      const { reset, maxConcurrent } = input;
      const { set } = machineLimitsOf(machineId);
      const shared = deps.sharedLimits?.ready() ? deps.sharedLimits : null;
      if (reset) {
        if (shared) shared.setTotals(machineId, null);
        else
          core.write((fx) => {
            repos.fleet.setSailLimits(machineId, null);
            fx.sail();
          });
        return machineLimitsOf(machineId);
      }
      // Null puts it back on Agent controls' number; left out, it stays as it is.
      const number = maxConcurrent === undefined ? set?.maxConcurrent : maxConcurrent;
      const next = OwnSailLimitsSchema.safeParse(number == null ? {} : { maxConcurrent: number });
      if (!next.success) throw new AppError("VALIDATION", "Invalid Sail limits", next.error.issues);
      const own = Object.keys(next.data).length > 0 ? next.data : null;
      if (shared) shared.setTotals(machineId, own);
      else
        core.write((fx) => {
          repos.fleet.setSailLimits(machineId, own);
          fx.sail();
        });
      return machineLimitsOf(machineId);
    },
    machineConfig: (machineId) => cloudMachineConfig(machineId),
    keepFromMachine(run, machine) {
      const kept = core.write((fx) => {
        const before = repos.sailRuns.get(run.id);
        // A run is the board's own when it has no machine: one with the same id here was never this machine's.
        if (before && before.machine?.id !== machine.id) return null;
        const taskId = run.taskId && repos.tasks.get(run.taskId) ? run.taskId : null;
        const projectId = run.projectId && repos.projects.get(run.projectId) ? run.projectId : null;
        let next: SailRun = { ...run, taskId, projectId, machine };
        if (before) {
          // Kept as history when it arrived (below): it stays so while the machine reports it under the same key.
          if (isRetried(before.dedupeKey) && unretiredKey(before.dedupeKey) === run.dedupeKey) {
            next = { ...next, dedupeKey: before.dedupeKey };
          }
          repos.sailRuns.update(next);
        } else {
          const holder = repos.sailRuns.byKey(run.automation, run.dedupeKey, run.dryRun);
          if (holder && SAIL_ACTIVE_STATUSES.includes(holder.status)) {
            // A run of the board's is doing the same work now: it is never retired under the run that is working.
            // A start handed to a machine gives up its key first (startOn.ts), so this is only a run gone astray.
            next = { ...next, dedupeKey: retiredKey(next) };
          } else if (holder) {
            // The board tried the same work before handing the task over (a start that failed, say): the machine has
            // done it since, so the board's run becomes history, as a retry would make it.
            repos.sailRuns.update({ ...holder, dedupeKey: retiredKey(holder), updatedAt: core.stamp() });
          }
          repos.sailRuns.insert(next);
        }
        if (taskId) fx.task(taskId);
        fx.sail();
        return {
          next,
          newlyFailed: next.status === "failed" && before?.status !== "failed",
        };
      });
      if (kept?.newlyFailed) autoPauseAfter(kept.next);
    },
    adopt(run, projectId, forTask, fence) {
      const at = core.stamp();
      const adopted: SailRun = {
        ...run,
        projectId,
        // Its own here, as the machine's other runs are.
        sentTo: null,
        // The board's key is the board's: a run it retries arrives under a new id with the same key.
        dedupeKey: `${ADOPTED_PREFIX}${run.id}${forTask ? `${ADOPTED_TASK_MARK}${forTask}` : ""}`,
        status: "running",
        dryRun: false,
        error: null,
        needsAttention: false,
        dismissedAt: null,
        finishedAt: null,
        startedAt: run.startedAt ?? at,
        updatedAt: at,
      };
      return core.write((fx) => {
        const known = repos.sailRuns.get(run.id);
        // Ended here already: a repeat of the board's request never makes it run again.
        if (known && !SAIL_ACTIVE_STATUSES.includes(known.status)) return known;
        if (known) repos.sailRuns.update(adopted);
        else repos.sailRuns.insert(adopted);
        if (fence !== undefined) repos.sailRuns.setFence(run.id, fence);
        fx.sail();
        return adopted;
      });
    },
    adoptedForTask: (taskId) => repos.sailRuns.adoptedForTask(`${ADOPTED_TASK_MARK}${taskId}`),
    adoptedFence: (runId) => repos.sailRuns.fenceOf(runId),

    adopted(runId) {
      const run = repos.sailRuns.get(runId);
      return run?.dedupeKey.startsWith(ADOPTED_PREFIX) ? run : null;
    },
    settle(runId, status, patch) {
      const at = core.stamp();
      core.write((fx) => {
        const run = repos.sailRuns.get(runId);
        if (!run) return;
        repos.sailRuns.update({
          ...run,
          ...patch,
          error: patch.error ?? null,
          status,
          finishedAt: at,
          updatedAt: at,
        });
        fx.sail();
      });
    },
    recover() {
      // A run replayed from a machine is that machine's to end: its restart wasn't this one.
      const stranded = repos.sailRuns.withStatus(SAIL_ACTIVE_STATUSES).filter((r) => !r.machine);
      const reattach: SailRecovery["reattach"] = [];
      if (stranded.length === 0) return { ended: 0, reattach };
      const strandedIds = new Set(stranded.map((r) => r.id));
      core.write((fx) => {
        const at = core.stamp();
        for (const run of stranded) {
          const error = `${BOARD_RESTARTED_ERROR} while this run was going`;
          // A run the board sent here is the board's to report: it fails it when this runner no longer knows the job.
          if (run.dedupeKey.startsWith(ADOPTED_PREFIX)) {
            repos.sailRuns.update({ ...run, status: "failed", error, finishedAt: at, updatedAt: at });
            continue;
          }
          // The machine its job went to, which may no longer hold the task (reassigned since): it has the job, and its
          // outcome. Its holder for a run recorded before that machine was noted.
          const ranOn = run.taskId ? repos.sailRuns.ranOn(run.id) : null;
          const onMachine = run.sentTo
            ? { machineId: run.sentTo.id }
            : ranOn
              ? { machineId: ranOn }
              : run.taskId
                ? repos.holds.get(run.taskId)
                : null;
          // Sent to the machine as a job under the run's id, which goes on there: the board reads it again rather than
          // fail it. A queued run was never sent, a T3 one (a nudge) went to this machine's T3 Code, and a command or
          // script goes as a job of its own id, which the machine can't be asked about by the run's.
          if (
            onMachine &&
            run.status === "running" &&
            !run.dryRun &&
            run.runner !== "t3" &&
            find(run.automation)?.needsAgent === true
          ) {
            const name = repos.fleet.get(onMachine.machineId)?.name ?? "the machine";
            const waiting: SailRun = {
              ...run,
              detail: `Re-attaching to ${name} after a board restart`,
              updatedAt: at,
            };
            repos.sailRuns.update(waiting);
            written(waiting);
            if (run.taskId) fx.task(run.taskId);
            reattach.push({ run: waiting, machineId: onMachine.machineId });
            continue;
          }
          // Only the PR automations are handed back (their keys follow the PR's head, so the engine re-checks that
          // the work is still needed; a Fix PRs run killed after its agent pushed may leave a second session to push
          // again, within its attempt cap). An agent launch (Start planned, Orchestrate) may have started something
          // nothing re-checks, so it is flagged for the user.
          // The key is retired as by `retry`, unless this work was cut short before: a run that itself restarts the
          // board must not loop. Runs stranded together don't make each other history.
          // A run for a task a machine holds that isn't re-attached may still have done something there (a nudge into
          // a thread): redoing it is left to the user, like any other launch.
          if (
            RETRIED_AFTER_RESTART.has(run.automation) &&
            !onMachine &&
            !run.dryRun &&
            !isSupersededRun(
              run,
              runsAround(run).filter((o) => o.id === run.id || !strandedIds.has(o.id)),
            ) &&
            !restartedBefore(run)
          ) {
            retireRestarted(fx, run, error, at);
            continue;
          }
          const failed: SailRun = {
            ...run,
            status: "failed",
            error: onMachine
              ? `${error}. It ran on ${repos.fleet.get(onMachine.machineId)?.name ?? "a machine"}, where its agent may still be working: look at the task before retrying`
              : error,
            needsAttention: run.taskId !== null,
            finishedAt: at,
            updatedAt: at,
          };
          repos.sailRuns.update(failed);
          written(failed);
          logRun(fx, failed);
          notifyEnded(failed);
        }
        fx.sail();
      });
      return { ended: stranded.length - reattach.length, reattach };
    },
    retireUnstarted(runId) {
      const run = runOf(runId);
      if (!SAIL_ACTIVE_STATUSES.includes(run.status)) {
        throw new AppError("CONFLICT", `Run ${runId} is ${run.status}, not going`);
      }
      const error = `${BOARD_RESTARTED_ERROR} before this run reached the machine`;
      if (!restartedBefore(run)) {
        return core.write((fx) => {
          const retired = retireRestarted(fx, run, error, core.stamp());
          fx.sail();
          return retired;
        });
      }
      // The same work was cut short by a restart before: a run that restarts the board itself mustn't loop.
      const at = core.stamp();
      return save(
        { ...run, status: "failed", error, needsAttention: run.taskId !== null, finishedAt: at, updatedAt: at },
        { log: true },
      );
    },
    requestRun(automation, projectId) {
      assertRunsHere(automation);
      const key = requestKey(automation, projectId);
      const waiting = runRequest(automation, projectId);
      if (waiting) return waiting;
      const at = core.stamp();
      requests.set(key, at);
      core.write((fx) => fx.sail());
      return at;
    },
    runRequest,
    clearRunRequest(automation, projectId) {
      requests.delete(requestKey(automation, projectId));
    },
  };
}
