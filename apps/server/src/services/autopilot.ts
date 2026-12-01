import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  taskLabel,
  AUTOMATION_WEEK_DAYS,
  AUTOMATION_WEEK_LAST_RUNS,
  AUTOPILOT_ACTIVE_STATUSES,
  AUTOPILOT_ACTOR,
  AUTOPILOT_AUTO_PAUSE_FAILURES,
  AUTOPILOT_START_PLANNED,
  automationHints,
  automationTitleOf,
  autoPauseReason,
  engineHints,
  AUTOPILOT_ORCHESTRATE,
  failureStreak,
  AUTOPILOT_FIX_PRS,
  AUTOPILOT_REVIEW_PRS,
  BOARD_RESTARTED_ERROR,
  CUSTOM_AUTOMATION_PREFIX,
  AutopilotEngineSettings,
  AutopilotKeptReason,
  capHandover,
  DEFAULT_AUTOPILOT_ENGINE,
  CHECK_FAILED_KEY_PREFIX,
  FIX_GAVE_UP_KEY_PREFIX,
  FIX_VERDICT_KEY_PREFIX,
  FIX_RESOLVE_KEY_PREFIX,
  isRetried,
  isSupersededRun,
  parseLogins,
  resolveAutopilot,
  RateLimitDeferralOutput,
  RETRIED_PREFIX,
  RUN_DELETE_MIN_AGE_MS,
  RUN_PAGE_DEFAULT,
  ScheduledAgentRunOutput,
  unretiredKey,
  type AutomationWeek,
  type AutopilotAutoPause,
  type AutopilotAutomation,
  type AutopilotModeSource,
  type AutopilotHint,
  type AutopilotNeed,
  type AutopilotOverview,
  type AutopilotRun,
  type AutopilotRunPage,
  type RunMachine,
  AutomationVariables,
  type AutopilotLimits,
  type MachineAutopilotConfig,
  type UpdateAutopilotLimitsInput,
  AutopilotLimits as AutopilotLimitsSchema,
  limitsOf,
  type AutopilotModeRow,
  type AutopilotScopeEntry,
  type AutopilotScopeKind,
  type AutopilotSetting,
  type AutopilotStatus,
  type DeleteAutopilotRunsInput,
  type DeleteAutopilotRunsResult,
  type ListAutopilotRunsQuery,
  type UpdateAutopilotEngineInput,
  type TaskSummary,
  type UpdateAutopilotSettingInput,
  isOnMode,
  PREVIEW_WINDOW_MS,
} from "@repo/contracts";
import { AUTOPILOT_AUTO_ARCHIVE } from "../autopilot/automations/autoArchive.ts";
import { startOfDay } from "../autopilot/limits.ts";
import { agentDefaultsFor } from "../autopilot/runnerOptions.ts";
import type { ActionResult, Automation, AutomationConfig, Candidate, RunPatch } from "../autopilot/types.ts";
import { nowIso } from "../db/database.ts";
import type { Repos } from "../db/repos/index.ts";
import type { RunDeleteFacts } from "../db/repos/autopilotRuns.ts";
import { AppError } from "../errors.ts";
import type { Core, Effects } from "./core.ts";
import { AUTOPILOT_ENGINE_KEY, AUTOPILOT_PAUSED_KEY } from "./autopilotKeys.ts";
import type { NotificationsService } from "./notifications.ts";
import type { Services } from "./types.ts";

export { AUTOPILOT_ENGINE_KEY, AUTOPILOT_PAUSED_KEY };
/** The tuning hints the user dismissed, by id, newest last. Machine state like pause: not in backups. */
export const AUTOPILOT_DISMISSED_HINTS_KEY = "autopilotDismissedHints";
const DISMISSED_HINTS_MAX = 200;

/** The engine settings stored, over the defaults; a value that no longer parses falls back to them. */
export function loadAutopilotEngine(repos: Repos): AutopilotEngineSettings {
  // One row, not the whole table: the service reads it on every resolve, for the agent defaults.
  const raw = repos.settings.get(AUTOPILOT_ENGINE_KEY);
  const stored = raw && typeof raw === "object" ? (raw as Partial<Record<keyof AutopilotEngineSettings, unknown>>) : {};
  const agentDefaults = stored.agentDefaults && typeof stored.agentDefaults === "object" ? stored.agentDefaults : {};
  const parsed = AutopilotEngineSettings.safeParse({
    ...DEFAULT_AUTOPILOT_ENGINE,
    ...stored,
    agentDefaults: { ...DEFAULT_AUTOPILOT_ENGINE.agentDefaults, ...agentDefaults },
  });
  return parsed.success ? parsed.data : DEFAULT_AUTOPILOT_ENGINE;
}

/** The epic a run on this task belongs to: its parent, or itself for an epic (Auto-archive runs on epic cards). */
const epicOf = (task: { id: string; kind: string; parentId: string | null } | null | undefined): string | null =>
  (task?.kind === "epic" ? task.id : task?.parentId) || null;

/** Pause and the runs in flight: what autopilot.changed and the board snapshot carry. */
export function loadAutopilotStatus(repos: Repos): AutopilotStatus {
  return {
    paused: repos.settings.all().get(AUTOPILOT_PAUSED_KEY) === true,
    active: repos.autopilotRuns
      .withStatus(AUTOPILOT_ACTIVE_STATUSES)
      .map(({ id, automation, taskId, projectId, status, machine }) => ({
        id,
        automation,
        taskId,
        projectId,
        status,
        machine: machine ?? null,
        epicId: taskId ? epicOf(repos.tasks.get(taskId)) : null,
      })),
  };
}

/** `defaults`: what applies where no scope sets a key, the board's agent defaults included. */
export const describeAutomation = (
  a: Automation,
  needs: string | null = null,
  defaults: AutopilotAutomation["defaults"] = a.defaults,
): AutopilotAutomation => ({
  key: a.key,
  title: a.title,
  description: a.description,
  needsAgent: a.needsAgent,
  epicScope: a.epicScope ?? true,
  needsRepo: a.needsRepo ?? false,
  alwaysOn: a.alwaysOn ?? false,
  group: a.group ?? "yours",
  blocked: a.blocked ?? null,
  needs,
  fields: a.fields,
  defaults,
});

/** An automation's effective state for one project (or the board, with null). */
export interface ResolvedAutomation {
  /** On or in Preview. */
  enabled: boolean;
  /** In Preview: its runs here are dry runs. */
  preview: boolean;
  /** The scope whose switch decided it. */
  source: AutopilotModeSource;
  /** Parsed over the automation's defaults; null when the stored config no longer parses. */
  config: AutomationConfig | null;
}

export interface RecordRunInput {
  automation: string;
  candidate: Candidate;
  dryRun: boolean;
}

/** Autopilot settings, the engine's limits and pause, and the run history (docs/features/autopilot.md). */
export interface AutopilotService {
  overview(): AutopilotOverview;
  status(): AutopilotStatus;
  automations(): readonly Automation[];
  engine(): AutopilotEngineSettings;
  updateEngine(input: UpdateAutopilotEngineInput): AutopilotEngineSettings;
  /** Pause all: no new runs start; runs already going finish. */
  setPaused(paused: boolean): AutopilotStatus;
  /**
   * Every automation as seen from a scope: its setting there and what it resolves to. An epic scope needs the
   * project it must be in (`projectId`); any other epic is not found.
   */
  scope(kind: AutopilotScopeKind, id: string | null, projectId?: string): AutopilotScopeEntry[];
  /**
   * Every switch that is set (not Inherit) at any scope, for the Where it runs widget: one read instead of a scope per
   * project and epic. Rows of an archived epic or project are listed too; the UI shows only scopes it has.
   */
  modes(): AutopilotModeRow[];
  /** Sets one automation's mode and/or config at a scope. Inherit with no config removes the row. */
  setScope(
    kind: AutopilotScopeKind,
    id: string | null,
    automation: string,
    input: UpdateAutopilotSettingInput,
    projectId?: string,
  ): AutopilotScopeEntry[];
  /**
   * What the engine uses: on or off, and the config, for the board (null), a project, or a task of the project in
   * `epicId` (an epic that is archived or in another project doesn't count).
   */
  resolve(automation: Automation, projectId: string | null, epicId?: string | null): ResolvedAutomation;
  /**
   * Projects with an epic, not archived, that switches the automation on (or, unless `live`, into Preview): the engine
   * must look there even when the project is off.
   */
  projectsWithEpicOn(automation: Automation, live?: boolean): ReadonlySet<string>;
  /** Epics with a setting of their own for the automation: their tasks follow the epic, not the project. */
  epicsWithOwnSetting(automation: Pick<Automation, "key" | "epicScope">): ReadonlySet<string>;
  /** Newest first. */
  runsForTask(taskId: string, limit?: number): AutopilotRun[];
  /** Newest first. */
  runsForProject(projectId: string, limit?: number): AutopilotRun[];
  /** One automation's runs in a project, newest first. */
  automationRunsForProject(automation: string, projectId: string, limit?: number): AutopilotRun[];
  /** An automation's last seven days, for its This week section. */
  week(automation: string): AutomationWeek;
  /** Hides a tuning hint until its situation changes (its id with it). */
  dismissHint(id: string): void;
  /** Whether the automation paused itself in the project after failing there in a row. */
  isAutoPaused(automation: string, projectId: string): boolean;
  /** Lifts an auto-pause; failures count again from now. Publishes autopilot.changed. */
  resumeAutoPause(automation: string, projectId: string): void;
  /** One page of an automation's (or every automation's) runs for the history page, newest first. */
  history(query: ListAutopilotRunsQuery): AutopilotRunPage;
  /**
   * Deletes runs by hand (the history page: nothing deletes them automatically), or with `preview` only counts what
   * would go. Runs the engine still reads, or may redo work without, are kept and reported with why: those still
   * queued or running, with a worktree on disk, on a task that isn't done, the latest answer of a scheduled agent in
   * its project, and any under a day old. One transaction; publishes autopilot.changed.
   */
  deleteRuns(input: DeleteAutopilotRunsInput): DeleteAutopilotRunsResult;
  hasRun(automation: string, dedupeKey: string, dryRun: boolean): boolean;
  /**
   * The handover the last successful run of a scheduled agent left in a project, for its next run; null when it has
   * none yet. A failed run leaves none, so the one before it is passed on. With `own`, only this server's own runs
   * count, not those kept from a machine's log (Orchestrate's standby on a machine, whose look covered only its tasks).
   */
  lastHandover(automation: string, projectId: string, options?: { own?: boolean }): string | null;
  /** The run that made this headless session; null when Autopilot didn't. */
  runForSession(sessionId: string): AutopilotRun | null;
  /**
   * When the board's setting for an automation (its switch or config) last changed; null when it has none. With a
   * project, the latest of the board's and that project's.
   */
  settingChangedAt(automation: string, projectId?: string): string | null;
  /** Finished headless runs that made a worktree, oldest first. */
  finishedWithWorktree(): AutopilotRun[];
  /** Real agent runs started and spend since `since`, and agent runs going now. */
  /**
   * Agent runs started and spent since `since`, and agent runs going now: this server's own, or with `machineId` the
   * ones replayed from that machine, so each machine's limits count only its own runs.
   */
  usage(
    agentAutomations: readonly string[],
    since: string,
    machineId?: string | null,
  ): { started: number; spendUsd: number; active: number };
  /**
   * On a board: keeps a run a machine's own Autopilot made, as the machine's log says it stands, under its id and
   * tagged with the machine. A run that newly failed counts toward pausing its automation in the project, as one
   * made here would. Its task's activity and notifications travel on their own.
   */
  keepFromMachine(run: AutopilotRun, machine: RunMachine): void;
  /**
   * Ends, as failed, the runs a machine's own Autopilot has going as the board last heard: the machine was removed, or
   * its database replaced, so nothing will end them. Returns how many.
   */
  endMachineRuns(machineId: string, error: string): number;
  /** Says Autopilot changed without changing anything here: what a connected machine has of it did. */
  touch(): void;
  /** A connected machine's Autopilot limits: its own once set, else the board's (`own: false`). */
  machineLimits(machineId: string): { limits: AutopilotLimits; own: boolean };
  /** Sets a machine's limits, partially over what it has now; `reset` goes back to the board's. */
  setMachineLimits(machineId: string, input: UpdateAutopilotLimitsInput): { limits: AutopilotLimits; own: boolean };
  /**
   * What a connected machine runs Autopilot by: the board's switches, engine settings with the machine's limits,
   * custom automations (pins as the machine's instance id), Pause all and the auto-pauses; with the projects a
   * scheduled automation pinned to it is on in, which the caller turns into what the machine clones.
   */
  machineConfig(machineId: string): Omit<MachineAutopilotConfig, "revision" | "projects" | "history"> & {
    history: AutopilotRun[];
    pinnedProjects: string[];
  };
  /**
   * Records a candidate as a run: queued, or skipped with "Would …" in dry-run. Null when the dedupe key already
   * has one (another pass got there first).
   */
  record(input: RecordRunInput): AutopilotRun | null;
  /**
   * Lets the engine try a finished run's work again: a run that failed (a board restart strands runs as failed) or
   * was skipped. The run stays as history under a retired dedupe key (`retried:<id>:<key>`), so the automation no
   * longer sees it, and its attention flag is lifted. The next pass decides whether there is still work: switches,
   * pause, quiet hours and the caps apply as usual.
   */
  retry(runId: string, actor: string): AutopilotRun;
  /**
   * Lifts the needs-attention flag the user has dealt with, without redoing anything: the run stays as it was (failed
   * or skipped, dedupe key kept), so the engine doesn't act on it again. Covers every flagged run of the task, so an
   * older flag doesn't surface in its place. Only a flagged run on a task, whose flag still stands, can be dismissed; dismissing again changes nothing.
   */
  dismiss(runId: string, actor: string): AutopilotRun;
  /** queued → running. */
  start(runId: string): AutopilotRun;
  /** Runner details on a run in flight. */
  update(runId: string, patch: RunPatch): AutopilotRun;
  /**
   * Gives a run another dedupe key: Start planned's run takes a hand-over key while it hands its task to a machine
   * that starts it itself, and its own key back when the hand-over fails. CONFLICT when another run has that key.
   */
  rekey(runId: string, dedupeKey: string): AutopilotRun;
  /** Ends a run with the action's result, logging it on the task. */
  finish(runId: string, result: ActionResult): AutopilotRun;
  /**
   * The runs deferred for a host's API rate limit (`rate_limited`, RateLimitDeferralOutput): each whose `retryAt` has
   * come is retired as by `retry` (unflagged), so the engine does its work again. Returns the hosts the rest still
   * hold, each with the latest `retryAt` among its runs.
   */
  releaseRateLimited(now: Date): Map<string, string>;
  /**
   * Records that a run's job was given up on because `machineId` couldn't be reached, so that once it is reached
   * again how the job really ended can be read there (remote-machines.md#a-machine-that-couldnt-be-reached).
   */
  markUnreachable(runId: string, machineId: string): void;
  /**
   * The runs given up on because `machineId` couldn't be reached that can still be corrected: failed, and neither
   * retried nor made history by a later run of the same work since. A marked run past correcting loses its mark.
   */
  unreachableOn(machineId: string): AutopilotRun[];
  /** Takes the mark `markUnreachable` set off a run whose job can no longer say how it ended. */
  clearUnreachable(runId: string): void;
  /**
   * Rewrites a run failed because its machine couldn't be reached with how its job really ended, read from that
   * machine once it could be: status, summary, error and what the runner recorded. The flag goes unless the real
   * outcome raises it, and with a success its inbox entry is marked read and an auto-pause this run caused is lifted.
   * One activity line on the task says so; nothing new is notified. Returns the run as it now stands.
   */
  correctOutcome(runId: string, result: ActionResult, machineName: string): AutopilotRun;
  /**
   * On a runner: keeps a run its board started and sent here, under the board's id, as running. It is the board's run:
   * nothing here logs it on the task, flags it or notifies anyone, since the board does when it ends. Kept so the
   * runner counts it as in flight, finds its session, and cleans up its worktree later.
   */
  adopt(run: AutopilotRun, projectId: string | null): AutopilotRun;
  /** On a runner: a run its board sent here (see `adopt`), by the board's id; null when it never came. */
  adopted(runId: string): AutopilotRun | null;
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
  recover(): AutopilotRecovery;
  /**
   * Ends a run `recover` left running for re-attaching, whose machine says it never got it: nothing ran, so its key
   * is retired as by `retry` (no flag) and the engine does the work again; unless a restart already cut the same work
   * short, when it is flagged as a stranded run is. Returns the run as it ended.
   */
  retireUnstarted(runId: string): AutopilotRun;
  /**
   * Asks for a run of an automation in a project now (Orchestrate's Run now), publishing autopilot.changed so the
   * engine looks at once. The automation's `check` turns it into a candidate and clears it. Kept in memory: a restart
   * drops it. Returns when it was asked for; asking again while one is waiting keeps the first.
   */
  requestRun(automation: string, projectId: string): string;
  /** When a run was asked for and not yet cleared; null when none is waiting or it is older than RUN_REQUEST_TTL_MS. */
  runRequest(automation: string, projectId: string): string | null;
  clearRunRequest(automation: string, projectId: string): void;
}

/** What `recover` did with the runs a restart left going. */
export interface AutopilotRecovery {
  /** How many it ended. */
  ended: number;
  /** The runs left running for the board to re-attach to on the machine that holds their task. */
  reattach: Array<{ run: AutopilotRun; machineId: string }>;
}

const RUN_LIMIT = 50;

/** Why a hand delete leaves this run alone, if it does (see `AutopilotService.deleteRuns`). */
function keptReason(run: RunDeleteFacts, now: number): AutopilotKeptReason | null {
  if (AUTOPILOT_ACTIVE_STATUSES.includes(run.status)) return "active";
  // The worktree cleanup finds a run's worktree through its row, so the row stays while the folder does.
  if (run.worktreePath && existsSync(run.worktreePath)) return "worktree";
  if (run.openTask) return "open_task";
  // These key their runs by the task's own state, so a deleted run lets them act on it again: Auto-archive on a task
  // someone unarchived, a custom trigger that still holds. (Other automations' keys follow a PR head, a slot or a
  // cursor that has moved on, or sit on tasks that are open while they matter.)
  if (
    run.taskId &&
    (run.automation === AUTOPILOT_AUTO_ARCHIVE || run.automation.startsWith(CUSTOM_AUTOMATION_PREFIX))
  ) {
    return "task_key";
  }
  if (run.latestAnswer) return "latest_answer";
  if (now - Date.parse(run.createdAt) < RUN_DELETE_MIN_AGE_MS) return "recent";
  return null;
}
/** How long a Run now request waits for the engine before it is dropped. */
export const RUN_REQUEST_TTL_MS = 60 * 60_000;

/** How many of a pinned automation's runs per project go to its machine as history. */
const PINNED_HISTORY = 200;
/** How long a retry of a machine's task-less run keeps being sent to it, for a machine that is away a while. */
const RETRY_SYNC_MS = 7 * 24 * 60 * 60 * 1000;

/** The dedupe key of a run a runner keeps for its board (see `adopt`). */
const ADOPTED_PREFIX = "machine:";

/** The automations whose run a restart cut short is retried once (see `recover`). */
const RETRIED_AFTER_RESTART: ReadonlySet<string> = new Set([AUTOPILOT_REVIEW_PRS, AUTOPILOT_FIX_PRS]);

export function createAutopilotService(
  core: Core,
  deps: {
    /** The catalogue, read on every call: custom automations come and go. */
    automations: () => readonly Automation[];
    notifications: NotificationsService;
    /**
     * An automation just started applying to these projects: its switch went on for them, or Pause all was lifted.
     * For automations that keep their own schedule and must not catch up on what passed meanwhile.
     */
    onEnabled?: (automation: string, projectIds: readonly string[]) => void;
    /** The same for epics with a setting of their own, when the automation turned on for their tasks. */
    onEpicEnabled?: (automation: string, epicIds: readonly string[]) => void;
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
    runWritten?: (run: AutopilotRun) => void;
    /**
     * Whether failures in a row pause an automation here. A runner leaves it to its board, which counts the runs it
     * replays and sends the pause back with its settings, so there is one place the user resumes it.
     */
    autoPause?: boolean;
    /** The board's services, for an automation's `retryRefusal` that reads beyond the runs (Task sessions). */
    services?: () => Services;
  },
): AutopilotService {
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

  const runOf = (id: string): AutopilotRun => {
    const run = repos.autopilotRuns.get(id);
    if (!run) throw new AppError("NOT_FOUND", `Autopilot run ${id} not found`);
    return run;
  };

  /** Checks the scope exists and returns its id as stored (null for the board). An epic must be one in `projectId`. */
  const checkScope = (kind: AutopilotScopeKind, id: string | null, projectId?: string): string | null => {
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
    all: readonly AutopilotSetting[],
    key: string,
    projectId: string | null,
    epicId: string | null = null,
  ) => {
    const automation = switchKey(key);
    const at = (kind: AutopilotScopeKind, id: string) =>
      all.find((s) => s.scopeKind === kind && s.scopeId === id && s.automation === automation);
    return [
      all.find((s) => s.scopeKind === "board" && s.automation === automation),
      projectId === null ? undefined : at("project", projectId),
      epicId === null ? undefined : at("epic", epicId),
    ];
  };

  /** The automation's defaults with the board's agent defaults laid over them: what applies where no scope sets a key. */
  const defaultsOf = (automation: Automation, board = loadAutopilotEngine(repos).agentDefaults): AutomationConfig => ({
    ...automation.defaults,
    ...agentDefaultsFor(automation, board),
  });

  const parseConfig = (automation: Automation, config: AutomationConfig, defaults = defaultsOf(automation)) =>
    automation.schema.safeParse({ ...defaults, ...config });

  const entries = (kind: AutopilotScopeKind, id: string | null, projectId?: string): AutopilotScopeEntry[] => {
    const all = repos.autopilotSettings.all();
    const board = loadAutopilotEngine(repos).agentDefaults;
    return deps
      .automations()
      .filter((automation) => !automation.partOf && (kind !== "epic" || epicScoped(automation)))
      .map((automation) => {
        const own = all.find((s) => s.scopeKind === kind && s.scopeId === id && s.automation === automation.key);
        const resolved = resolveAutopilot(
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
  const epicsWithOwnSetting = (automation: Pick<Automation, "key" | "epicScope">): string[] => {
    if (!epicScoped(automation)) return [];
    return repos.autopilotSettings
      .all()
      .filter((s) => s.scopeKind === "epic" && s.automation === automation.key)
      .filter((s) => s.mode !== "inherit" || Object.keys(s.config).length > 0)
      .map((s) => repos.tasks.get(s.scopeId!))
      .filter((epic) => epic && countsAsScope(epic.id, epic.projectId))
      .map((epic) => epic!.id);
  };

  /** Whether the automation is on (in Preview too) and live for each of these epics' tasks, as the engine resolves it. */
  const epicStates = (
    automation: Automation,
    epicIds: Iterable<string>,
  ): Map<string, { on: boolean; live: boolean }> => {
    const all = repos.autopilotSettings.all();
    const states = new Map<string, { on: boolean; live: boolean }>();
    for (const epicId of epicIds) {
      const epic = repos.tasks.get(epicId);
      if (!epic || !countsAsScope(epic.id, epic.projectId)) continue;
      const resolved = resolveAutopilot(chainFor(all, automation.key, epic.projectId, epic.id));
      states.set(epicId, { on: resolved.enabled, live: resolved.enabled && !resolved.preview });
    }
    return states;
  };

  /**
   * The projects an automation is on for (in Preview too), with the board's setting and any project's own taken into
   * account; with `live`, only those where it runs for real.
   */
  const enabledProjects = (key: string, live = false): string[] => {
    const all = repos.autopilotSettings.all();
    const always = find(key)?.alwaysOn === true;
    return repos.projects
      .list()
      .filter((p) => {
        if (always) return true;
        const resolved = resolveAutopilot(chainFor(all, key, p.id));
        return resolved.enabled && (!live || !resolved.preview);
      })
      .map((p) => p.id);
  };

  const logRun = (fx: Effects, run: AutopilotRun) => {
    if (!run.taskId) return;
    fx.log(run.taskId, AUTOPILOT_ACTOR, "autopilot_run", {
      automation: run.automation,
      title: titleOf(run.automation),
      status: run.status,
      summary: run.summary,
      ...(run.dryRun ? { dryRun: true } : {}),
      ...(run.error ? { error: run.error } : {}),
    });
  };

  /** A real run that failed, or that ended asking for the user, goes to the inbox once. */
  const notifyEnded = (run: AutopilotRun) => {
    if (run.dryRun || (run.status !== "failed" && !run.needsAttention)) return;
    const task = run.taskId ? repos.tasks.get(run.taskId) : null;
    const title = titleOf(run.automation);
    deps.notifications.notify({
      kind: "autopilot_failed",
      taskId: run.taskId,
      title: run.status === "failed" ? `${title} failed` : `${title} needs you`,
      body: [task ? `${taskLabel(task)} ${task.title}` : null, run.error ?? run.summary].filter(Boolean).join("\n"),
      dedupeKey: `autopilot:${run.id}`,
    });
  };

  /** The runs on the same task (or, without one, in the same project), newest first. */
  const runsAround = (run: AutopilotRun): AutopilotRun[] =>
    run.taskId
      ? repos.autopilotRuns.forTask(run.taskId, 500)
      : run.projectId
        ? repos.autopilotRuns.forProject(run.projectId, 500)
        : [];

  const retiredKey = (run: AutopilotRun) => `${RETRIED_PREFIX}${run.id}:${run.dedupeKey}`;

  /** Whether a restart already cut short an earlier run of the same work (same automation and key). */
  const restartedBefore = (run: AutopilotRun): boolean =>
    runsAround(run).some(
      (o) =>
        o.automation === run.automation &&
        !o.dryRun &&
        isRetried(o.dedupeKey) &&
        unretiredKey(o.dedupeKey) === run.dedupeKey &&
        (o.error ?? "").startsWith(BOARD_RESTARTED_ERROR),
    );

  /** Tells a runner's log about one of its own runs, inside the write that changed it. */
  const written = (run: AutopilotRun) => {
    if (!run.dedupeKey.startsWith(ADOPTED_PREFIX)) deps.runWritten?.(run);
  };

  /** Fails a run a restart cut short with its key retired as by `retry`, unflagged, so the engine does it again. */
  const retireRestarted = (fx: Effects, run: AutopilotRun, error: string, at: string): AutopilotRun => {
    const retired: AutopilotRun = {
      ...run,
      status: "failed",
      error,
      dedupeKey: retiredKey(run),
      needsAttention: false,
      finishedAt: at,
      updatedAt: at,
    };
    repos.autopilotRuns.update(retired);
    written(retired);
    if (run.taskId) {
      fx.log(run.taskId, AUTOPILOT_ACTOR, "autopilot_run", {
        automation: run.automation,
        title: titleOf(run.automation),
        status: "retried",
        reason: "restart",
        summary: run.summary,
      });
    }
    return retired;
  };

  const save = (run: AutopilotRun, opts: { log?: boolean } = {}): AutopilotRun => {
    core.write((fx) => {
      repos.autopilotRuns.update(run);
      written(run);
      if (opts.log) logRun(fx, run);
      // The card's attention reason may change with the run.
      else if (run.taskId) fx.task(run.taskId);
      if (run.finishedAt) notifyEnded(run);
      fx.autopilot();
    });
    return run;
  };

  /** Which of the projects an automation is on in (or one of whose epics it is on in) won't run it, and why, or null. */
  const needsOf = (automation: Automation): string | null => {
    if (!automation.needs) return null;
    const settings = repos.autopilotSettings.all();
    const withEpicOn = new Set(
      epicScoped(automation)
        ? settings.flatMap((s) => {
            if (s.scopeKind !== "epic" || !isOnMode(s.mode) || s.automation !== automation.key) return [];
            const epic = repos.tasks.get(s.scopeId!);
            return epic && countsAsScope(epic.id, epic.projectId) ? [epic.projectId] : [];
          })
        : [],
    );
    const on = repos.projects
      .list()
      .filter((p) => withEpicOn.has(p.id) || resolveAutopilot(chainFor(settings, automation.key, p.id, null)).enabled);
    return automation.needs(on);
  };

  const usage = (agentAutomations: readonly string[], since: string, machineId: string | null = null) => {
    const agents = new Set(agentAutomations);
    return {
      started: repos.autopilotRuns.startedSince(agentAutomations, since, machineId),
      spendUsd: repos.autopilotRuns.spendSince(since, machineId),
      active: repos.autopilotRuns.withStatus(AUTOPILOT_ACTIVE_STATUSES).filter(
        (r) =>
          // Each machine's limits count its own runs: one replayed from a machine is that machine's.
          (r.machine?.id ?? null) === machineId &&
          !r.dryRun &&
          agents.has(r.automation) &&
          !r.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX) &&
          !r.dedupeKey.startsWith(FIX_RESOLVE_KEY_PREFIX) &&
          !r.dedupeKey.startsWith(FIX_VERDICT_KEY_PREFIX) &&
          !r.dedupeKey.startsWith(CHECK_FAILED_KEY_PREFIX),
      ).length,
    };
  };

  /**
   * The Needs you list: failed runs whose flag still stands on their task (one per task, the latest), drafts waiting
   * for review, then automations that can't run as set up. Only a run on a task is flagged (and can be dismissed), so
   * a task-less failure (a digest's) shows on its automation's row instead.
   */
  const needsYou = (described: readonly AutopilotAutomation[]): AutopilotNeed[] => {
    const seen = new Set<string>();
    const failed = repos.autopilotRuns.standingFailures(50).flatMap((run): AutopilotNeed[] => {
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
    const now = core.now().getTime();
    const drafts = repos.autopilotDrafts
      .all()
      .filter((d) => Date.parse(d.expiresAt) > now)
      .map((d): AutopilotNeed => ({
        kind: "draft",
        draftId: d.id,
        name: d.bundle.name,
        replaces: d.replaces
          ? { id: d.replaces, name: repos.autopilotCustom.get(d.replaces)?.name ?? d.bundle.name }
          : null,
        createdBy: d.createdBy,
        createdAt: d.createdAt,
      }));
    const setup = described.flatMap((a): AutopilotNeed[] =>
      a.blocked || a.needs
        ? [{ kind: "setup", automation: a.key, title: a.title, reason: (a.blocked ?? a.needs)! }]
        : [],
    );
    // Other people's PRs Review PRs found clean that only the user can approve, while it still reviews them there: a row
    // left from before the source (or the author) was switched off would never be lifted by a poll.
    const autopilotSettings = repos.autopilotSettings.all();
    const reviewPrs = deps.automations().find((a) => a.key === AUTOPILOT_REVIEW_PRS);
    const stillReviewed = (projectId: string, author: string | null): boolean => {
      if (!reviewPrs) return false;
      const resolved = resolveAutopilot(chainFor(autopilotSettings, AUTOPILOT_REVIEW_PRS, projectId, null));
      const config = { ...reviewPrs.defaults, ...resolved.config };
      return resolved.enabled && config.otherPrs === true && parseLogins(config.otherAuthors).includes(author ?? "");
    };
    const approvals = repos.repoPrReviews
      .ready()
      .filter((r) => stillReviewed(r.projectId, r.author))
      .map((r): AutopilotNeed => ({
        kind: "pr_approval",
        url: r.url,
        pr: `${r.repo}${taskLabel(r)}`,
        title: r.title,
        author: r.author,
        reason: r.reasonDetail ?? "ready for your approval",
        since: r.readySince!,
      }));
    return [...failed, ...approvals, ...drafts, ...setup];
  };

  /** Local midnight `days` days before today's. */
  const dayStart = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  const localDate = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  const week = (automation: string): AutomationWeek => {
    const now = core.now();
    const days = Array.from({ length: AUTOMATION_WEEK_DAYS }, (_, i) => dayStart(now, AUTOMATION_WEEK_DAYS - 1 - i));
    const since = days[0]!.toISOString();
    const runs = repos.autopilotRuns.automationSince(automation, since);
    const real = runs.filter((r) => !r.dryRun);
    const acted = real.filter((r) => r.status !== "skipped");
    // Newest first, as the repo lists them.
    const gaveUpRuns = (budget: string) =>
      real.filter((r) => {
        const k = unretiredKey(r.dedupeKey);
        return k.startsWith(FIX_GAVE_UP_KEY_PREFIX) && k.endsWith(`:${budget}`);
      });
    const gaveUp = (budget: string) => new Set(gaveUpRuns(budget).map((r) => unretiredKey(r.dedupeKey))).size;
    return {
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
      lastRuns: repos.autopilotRuns.latestFinishedOf(automation, AUTOMATION_WEEK_LAST_RUNS),
    };
  };

  /** When the automation's setting last changed at the board, or at the board or the project when one is given. */
  const settingChangedAt = (automation: string, projectId?: string): string | null =>
    repos.autopilotSettings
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

  const dismissedHints = (): string[] => {
    const stored = repos.settings.all().get(AUTOPILOT_DISMISSED_HINTS_KEY);
    return Array.isArray(stored) ? stored.filter((v): v is string => typeof v === "string") : [];
  };

  /** Every tuning hint the user hasn't dismissed: Autopilot-wide first, then each automation's that is on somewhere. */
  const hints = (today: { agentRuns: number; spendUsd: number }): AutopilotHint[] => {
    const engine = loadAutopilotEngine(repos);
    const dismissed = new Set(dismissedHints());
    const all = [...engineHints({ engine, today, date: localDate(core.now()) })];
    for (const automation of deps.automations()) {
      // A part's hints would point at settings it doesn't have.
      if (automation.partOf) continue;
      const projects = enabledProjects(automation.key);
      const board = resolveAutopilot(chainFor(repos.autopilotSettings.all(), automation.key, null));
      if (projects.length === 0 && !board.enabled) continue;
      const parsed = parseConfig(automation, board.config);
      let planned: { flagged: number; unflagged: { id: string; number: number }[] } | undefined;
      if (automation.key === AUTOPILOT_START_PLANNED && deps.plannedTasks) {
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
          flagged: ready.filter((t) => t.autopilot === true).length,
          unflagged: ready.filter((t) => t.autopilot === null).map((t) => ({ id: t.id, number: t.number })),
        };
      }
      const thisWeek = week(automation.key);
      const changedAt = settingChangedAt(automation.key);
      const runsSinceConfigChange = repos.autopilotRuns
        .automationSince(automation.key, changedAt && changedAt > thisWeek.since ? changedAt : thisWeek.since)
        .filter((r) => !r.dryRun && r.status !== "skipped").length;
      all.push(
        ...automationHints({
          automation,
          week: thisWeek,
          runsSinceConfigChange,
          boardConfig: parsed.success ? parsed.data : automation.defaults,
          planned,
        }),
      );
    }
    return all.filter((h) => !dismissed.has(h.id));
  };

  const autoPaused = (): AutopilotAutoPause[] =>
    repos.autopilotAutoPauses.paused().flatMap((p) => {
      const project = repos.projects.get(p.projectId);
      if (!project || !find(p.automation)) return [];
      return [
        {
          automation: p.automation,
          projectId: p.projectId,
          projectTitle: project.title,
          reason: p.reason ?? "",
          pausedAt: p.pausedAt!,
        },
      ];
    });

  /**
   * After a real run in a project fails: when it is the automation's AUTOPILOT_AUTO_PAUSE_FAILURES-th failure there in
   * a row (since it was last resumed), pauses the automation in that project and tells the user.
   */
  const autoPauseAfter = (run: AutopilotRun) => {
    if (deps.autoPause === false || run.dryRun || !run.projectId) return;
    // A part has no switch to resume it from; each failure is flagged on its task instead.
    if (find(run.automation)?.partOf) return;
    // A machine's Orchestrate is its standby while the board was away: its failures say something about that machine,
    // not about the board's own looks, which they mustn't pause just as the board takes over again (orchestrate.ts).
    const standbyRun = (r: AutopilotRun) => r.automation === AUTOPILOT_ORCHESTRATE && r.machine !== null;
    if (standbyRun(run)) return;
    const current = repos.autopilotAutoPauses.get(run.automation, run.projectId);
    if (current?.pausedAt) return;
    const streak = failureStreak(
      repos.autopilotRuns
        .finishedInProject(run.automation, run.projectId, current?.countedFrom ?? null, 20)
        .filter((r) => !standbyRun(r)),
    );
    if (streak.count < AUTOPILOT_AUTO_PAUSE_FAILURES) return;
    const project = repos.projects.get(run.projectId);
    if (!project) return;
    const at = nowIso();
    const reason = autoPauseReason(streak.count, streak.last);
    const title = titleOf(run.automation);
    core.write((fx) => {
      repos.autopilotAutoPauses.pause(run.automation, run.projectId!, at, reason, run.id);
      fx.autopilot();
    });
    deps.notifications.notify({
      kind: "autopilot_failed",
      taskId: null,
      title: `${title} paused in ${project.title}`,
      body: `${reason}\nIt stays paused there until you resume it in Settings → Autopilot.`,
      dedupeKey: `autopilot-paused:${run.automation}:${run.projectId}:${at}`,
    });
  };

  const machineLimitsOf = (machineId: string): { limits: AutopilotLimits; own: boolean } => {
    if (!repos.machines.get(machineId)) throw new AppError("NOT_FOUND", `Machine ${machineId} not found`);
    const own = repos.machines.autopilotLimits(machineId);
    return own ? { limits: own, own: true } : { limits: limitsOf(loadAutopilotEngine(repos)), own: false };
  };

  return {
    overview: () => {
      const engine = loadAutopilotEngine(repos);
      const automations = deps
        .automations()
        .filter((automation) => !automation.partOf)
        .map((automation) =>
          describeAutomation(automation, needsOf(automation), defaultsOf(automation, engine.agentDefaults)),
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
      const { started, spendUsd } = usage(agents, startOfDay(core.now()));
      return {
        paused: loadAutopilotStatus(repos).paused,
        engine,
        automations,
        parts,
        today: { agentRuns: started, spendUsd },
        needsYou: needsYou(automations),
        autoPaused: autoPaused(),
        hints: hints({ agentRuns: started, spendUsd }),
        lastRuns: repos.autopilotRuns.latestFinished(),
        previewRuns: repos.autopilotRuns.dryRunCountsSince(
          new Date(core.now().getTime() - PREVIEW_WINDOW_MS).toISOString(),
        ),
      };
    },
    status: () => loadAutopilotStatus(repos),
    automations: () => deps.automations(),
    engine: () => loadAutopilotEngine(repos),
    updateEngine(input) {
      const current = loadAutopilotEngine(repos);
      const next = AutopilotEngineSettings.safeParse({
        ...current,
        ...input,
        quietHours: { ...current.quietHours, ...input.quietHours },
        agentDefaults: { ...current.agentDefaults, ...input.agentDefaults },
      });
      if (!next.success) throw new AppError("VALIDATION", "Invalid Autopilot settings", next.error.issues);
      core.write((fx) => {
        repos.settings.set(AUTOPILOT_ENGINE_KEY, next.data);
        fx.autopilot();
      });
      return next.data;
    },
    setPaused(paused) {
      const wasPaused = loadAutopilotStatus(repos).paused;
      core.write((fx) => {
        repos.settings.set(AUTOPILOT_PAUSED_KEY, paused);
        fx.autopilot();
      });
      if (wasPaused && !paused) {
        for (const a of deps.automations()) {
          deps.onEnabled?.(a.key, enabledProjects(a.key));
          const epics = [...epicStates(a, epicsWithOwnSetting(a))].filter(([, state]) => state.on).map(([id]) => id);
          if (epics.length > 0) deps.onEpicEnabled?.(a.key, epics);
        }
      }
      return loadAutopilotStatus(repos);
    },
    scope(kind, id, projectId) {
      return entries(kind, checkScope(kind, id, projectId), projectId);
    },
    modes() {
      return repos.autopilotSettings
        .all()
        .filter((s) => s.mode !== "inherit")
        .map((s) => ({ scopeKind: s.scopeKind, scopeId: s.scopeId, automation: s.automation, mode: s.mode }));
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
        throw new AppError("VALIDATION", automation.blocked);
      }
      const own = repos.autopilotSettings.forScope(kind, scopeId).find((s) => s.automation === key);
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
      const before = new Set(enabledProjects(key));
      const liveBefore = new Set(enabledProjects(key, true));
      // Epics with their own setting follow it rather than the project, so their switching on is tracked apart.
      const ownBefore = new Set(epicsWithOwnSetting(automation));
      const watched = new Set([...ownBefore, ...(kind === "epic" && scopeId ? [scopeId] : [])]);
      const epicsBefore = epicStates(automation, watched);
      core.write((fx) => {
        if (mode === "inherit" && Object.keys(config).length === 0 && lastOnMode === null) {
          repos.autopilotSettings.delete(kind, scopeId, key);
        } else {
          repos.autopilotSettings.upsert({
            scopeKind: kind,
            scopeId,
            automation: key,
            mode,
            config,
            lastOnMode,
            updatedAt: nowIso(),
          });
        }
        fx.autopilot();
      });
      const enabledNow = new Set(enabledProjects(key));
      // Run now requests where the automation just went off are dropped, not kept for when it's back on.
      for (const wasOn of before) if (!enabledNow.has(wasOn)) requests.delete(requestKey(key, wasOn));
      // Going from Preview to On starts it too: what Preview only recorded isn't caught up on.
      const liveNow = new Set(enabledProjects(key, true));
      const started = [...enabledNow].filter(
        (enabledId) => !before.has(enabledId) || (liveNow.has(enabledId) && !liveBefore.has(enabledId)),
      );
      if (started.length > 0) deps.onEnabled?.(key, started);
      const gainedOwn = epicsWithOwnSetting(automation).filter((epicId) => !ownBefore.has(epicId));
      if (gainedOwn.length > 0) deps.onEpicOwnSetting?.(key, gainedOwn);
      const epicsStarted = [...epicStates(automation, watched)]
        .filter(([epicId, now]) => {
          const was = epicsBefore.get(epicId);
          return (now.on && !was?.on) || (now.live && !was?.live);
        })
        .map(([epicId]) => epicId);
      if (epicsStarted.length > 0) deps.onEpicEnabled?.(key, epicsStarted);
      return entries(kind, scopeId, projectId);
    },
    resolve(automation, projectId, epicId = null) {
      const epic = epicScoped(automation) && countsAsScope(epicId, projectId) ? epicId : null;
      const resolved = resolveAutopilot(chainFor(repos.autopilotSettings.all(), automation.key, projectId, epic));
      const parsed = parseConfig(automation, resolved.config);
      return {
        enabled: automation.alwaysOn ? true : resolved.enabled,
        preview: automation.alwaysOn ? false : resolved.preview,
        source: resolved.source,
        config: parsed.success ? parsed.data : null,
      };
    },
    epicsWithOwnSetting: (automation) => new Set(epicsWithOwnSetting(automation)),
    projectsWithEpicOn(automation, live = false) {
      const projects = new Set<string>();
      if (!epicScoped(automation)) return projects;
      for (const s of repos.autopilotSettings.all()) {
        if (s.scopeKind !== "epic" || s.automation !== automation.key) continue;
        if (!(live ? s.mode === "on" : isOnMode(s.mode))) continue;
        const epic = repos.tasks.get(s.scopeId!);
        if (epic && countsAsScope(epic.id, epic.projectId)) projects.add(epic.projectId);
      }
      return projects;
    },
    runsForTask: (taskId, limit = RUN_LIMIT) => repos.autopilotRuns.forTask(taskId, limit),
    runsForProject: (projectId, limit = RUN_LIMIT) => repos.autopilotRuns.forProject(projectId, limit),
    automationRunsForProject: (automation, projectId, limit = RUN_LIMIT) =>
      repos.autopilotRuns.forProjectAutomation(projectId, automation, limit),
    week(key) {
      automationOf(key);
      return week(key);
    },
    dismissHint(id) {
      const kept = dismissedHints().filter((d) => d !== id);
      core.write((fx) => {
        repos.settings.set(AUTOPILOT_DISMISSED_HINTS_KEY, [...kept, id].slice(-DISMISSED_HINTS_MAX));
        fx.autopilot();
      });
    },
    isAutoPaused: (automation, projectId) => !!repos.autopilotAutoPauses.get(automation, projectId)?.pausedAt,
    resumeAutoPause(automation, projectId) {
      if (!repos.projects.get(projectId)) throw new AppError("NOT_FOUND", `Project ${projectId} not found`);
      if (!repos.autopilotAutoPauses.get(automation, projectId)?.pausedAt) {
        throw new AppError("CONFLICT", `${titleOf(automation)} isn't paused in this project`);
      }
      core.write((fx) => {
        repos.autopilotAutoPauses.resume(automation, projectId, nowIso());
        deps.notifications.resolve({ keyPrefix: `autopilot-paused:${automation}:${projectId}:` });
        fx.autopilot();
      });
      // Like lifting Pause all: what keeps its own schedule doesn't catch up on what passed while paused.
      deps.onEnabled?.(automation, [projectId]);
    },
    history({ cursor, limit = RUN_PAGE_DEFAULT, ...filter }) {
      const page = repos.autopilotRuns.history(filter, cursor, limit);
      if (page === "invalid") throw new AppError("VALIDATION", "Invalid cursor");
      return page;
    },
    deleteRuns({ ids, filter, preview = false }) {
      const weigh = (): { deletable: string[]; kept: Map<AutopilotKeptReason, number> } => {
        const asked = ids ?? repos.autopilotRuns.idsMatching(filter!);
        const now = Date.now();
        const deletable: string[] = [];
        const kept = new Map<AutopilotKeptReason, number>();
        for (const facts of repos.autopilotRuns.deleteFacts(asked)) {
          const reason = keptReason(facts, now);
          if (reason) kept.set(reason, (kept.get(reason) ?? 0) + 1);
          else deletable.push(facts.id);
        }
        return { deletable, kept };
      };
      const result = ({ kept }: ReturnType<typeof weigh>, deleted: number): DeleteAutopilotRunsResult => ({
        preview,
        deleted,
        kept: [...kept.values()].reduce((sum, n) => sum + n, 0),
        keptReasons: AutopilotKeptReason.options.flatMap((reason) =>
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
        const deleted = repos.autopilotRuns.deleteIds(weighed.deletable);
        if (deleted > 0) fx.autopilot();
        return result(weighed, deleted);
      });
    },
    hasRun: (automation, dedupeKey, dryRun) => repos.autopilotRuns.exists(automation, dedupeKey, dryRun),
    lastHandover(automation, projectId, options) {
      const parsed = ScheduledAgentRunOutput.safeParse(
        repos.autopilotRuns.lastScheduledAnswer(automation, projectId, options)?.output,
      );
      return parsed.success && parsed.data.handover ? capHandover(parsed.data.handover) : null;
    },
    runForSession: (sessionId) => repos.autopilotRuns.forSession(sessionId),
    settingChangedAt,
    finishedWithWorktree: () => repos.autopilotRuns.finishedWithWorktree(),
    usage,
    record({ automation, candidate, dryRun }) {
      const at = nowIso();
      const run: AutopilotRun = {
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
        createdAt: at,
        startedAt: null,
        finishedAt: dryRun ? at : null,
        updatedAt: at,
      };
      return core.write((fx) => {
        if (repos.autopilotRuns.exists(automation, candidate.dedupeKey, dryRun)) return null;
        repos.autopilotRuns.insert(run);
        written(run);
        if (dryRun) logRun(fx, run);
        fx.autopilot();
        return run;
      });
    },
    retry(runId, actor) {
      const run = runOf(runId);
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
      const retired: AutopilotRun = {
        ...run,
        dedupeKey: retiredKey(run),
        needsAttention: false,
        updatedAt: nowIso(),
      };
      core.write((fx) => {
        repos.autopilotRuns.update(retired);
        if (run.taskId) {
          fx.log(run.taskId, actor, "autopilot_run", {
            automation: run.automation,
            title: titleOf(run.automation),
            status: "retried",
            summary: run.summary,
          });
        }
        fx.autopilot();
      });
      return retired;
    },
    dismiss(runId, actor) {
      const run = runOf(runId);
      // Dismissing twice (a second tab, a double click) already did what was asked.
      if (run.dismissedAt) return run;
      if (!run.taskId || !run.needsAttention) throw new AppError("CONFLICT", "This run isn't flagged for attention");
      if (!repos.autopilotRuns.attentionFor([run.taskId]).has(run.taskId)) {
        throw new AppError("CONFLICT", "This run's flag no longer stands, so there is nothing to dismiss");
      }
      const at = nowIso();
      core.write((fx) => {
        repos.autopilotRuns.dismissFlagged(run.taskId!, at);
        fx.log(run.taskId!, actor, "autopilot_run", {
          automation: run.automation,
          title: titleOf(run.automation),
          status: "dismissed",
          summary: run.summary,
        });
        fx.autopilot();
      });
      return runOf(runId);
    },
    start(runId) {
      const run = runOf(runId);
      if (run.status !== "queued") throw new AppError("CONFLICT", `Run ${runId} is ${run.status}, not queued`);
      const at = nowIso();
      // The folder it works from, as the project has it now: on a runner that is the checkout the user chose there.
      const projectId = run.projectId ?? (run.taskId ? (repos.tasks.get(run.taskId)?.projectId ?? null) : null);
      const checkoutPath = (projectId ? repos.projects.get(projectId)?.workspaceRoot : null) ?? null;
      return save({ ...run, status: "running", startedAt: at, updatedAt: at, checkoutPath }, { log: true });
    },
    update(runId, patch) {
      return save({ ...runOf(runId), ...patch, updatedAt: nowIso() });
    },
    rekey(runId, dedupeKey) {
      const run = runOf(runId);
      if (run.dedupeKey === dedupeKey) return run;
      if (repos.autopilotRuns.exists(run.automation, dedupeKey, run.dryRun)) {
        throw new AppError("CONFLICT", `Another ${run.automation} run already has the key ${dedupeKey}`);
      }
      return save({ ...run, dedupeKey, updatedAt: nowIso() });
    },
    finish(runId, result) {
      const run = runOf(runId);
      const { status = "succeeded", summary, error, needsAttention, release, ...patch } = result;
      const at = nowIso();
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
      const due: AutopilotRun[] = [];
      for (const run of repos.autopilotRuns.deferredBy("rate_limited")) {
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
        const at = nowIso();
        core.write((fx) => {
          for (const run of due) {
            const retired: AutopilotRun = { ...run, dedupeKey: retiredKey(run), needsAttention: false, updatedAt: at };
            repos.autopilotRuns.update(retired);
            written(retired);
            if (run.taskId) {
              fx.log(run.taskId, AUTOPILOT_ACTOR, "autopilot_run", {
                automation: run.automation,
                title: titleOf(run.automation),
                status: "retried",
                reason: "rate_limit",
                summary: run.summary,
              });
            }
          }
          fx.autopilot();
        });
      }
      return held;
    },
    markUnreachable(runId, machineId) {
      runOf(runId);
      repos.autopilotRuns.markUnreachable(runId, machineId);
    },
    unreachableOn(machineId) {
      return repos.autopilotRuns.unreachableOn(machineId).filter((run) => {
        if (!isRetried(run.dedupeKey) && !isSupersededRun(run, runsAround(run))) return true;
        // Tried again, or done again since: the run is history, which a late answer mustn't rewrite.
        repos.autopilotRuns.clearUnreachable(run.id);
        return false;
      });
    },
    clearUnreachable(runId) {
      repos.autopilotRuns.clearUnreachable(runId);
    },
    correctOutcome(runId, result, machineName) {
      const run = runOf(runId);
      if (run.status !== "failed") throw new AppError("CONFLICT", `Run ${runId} is ${run.status}, not failed`);
      const { status = "succeeded", summary, error, needsAttention, release: _release, ...patch } = result;
      const corrected: AutopilotRun = {
        ...run,
        ...patch,
        status,
        summary: summary ?? run.summary,
        error: status === "failed" ? (error ?? run.error) : (error ?? null),
        // The flag was raised for an outcome that wasn't known; what is known now decides it.
        needsAttention: Boolean(needsAttention),
        updatedAt: nowIso(),
      };
      let lifted: string | null = null;
      core.write((fx) => {
        repos.autopilotRuns.update(corrected);
        repos.autopilotRuns.clearUnreachable(run.id);
        written(corrected);
        if (run.taskId) {
          fx.log(run.taskId, AUTOPILOT_ACTOR, "autopilot_run", {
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
          deps.notifications.resolve({ keyPrefix: `autopilot:${run.id}` });
          const pause = run.projectId ? repos.autopilotAutoPauses.get(run.automation, run.projectId) : null;
          // Only the pause this run's failure caused: another failure's stands, whatever this one turned out to be.
          if (pause?.pausedAt && pause.runId === run.id) {
            repos.autopilotAutoPauses.unpause(run.automation, pause.projectId);
            deps.notifications.resolve({ keyPrefix: `autopilot-paused:${run.automation}:${pause.projectId}:` });
            lifted = pause.projectId;
          }
        }
        fx.autopilot();
      });
      // As for a resume: what keeps its own schedule doesn't catch up on what passed while paused.
      if (lifted) deps.onEnabled?.(run.automation, [lifted]);
      return runOf(runId);
    },
    machineLimits: (machineId) => machineLimitsOf(machineId),
    touch: () => core.write((fx) => fx.autopilot()),
    endMachineRuns(machineId, error) {
      const stranded = repos.autopilotRuns
        .withStatus(AUTOPILOT_ACTIVE_STATUSES)
        .filter((r) => r.machine?.id === machineId);
      if (stranded.length === 0) return 0;
      core.write((fx) => {
        const at = nowIso();
        for (const run of stranded) {
          const failed: AutopilotRun = {
            ...run,
            status: "failed",
            error,
            needsAttention: run.taskId !== null,
            finishedAt: at,
            updatedAt: at,
          };
          repos.autopilotRuns.update(failed);
          logRun(fx, failed);
          notifyEnded(failed);
        }
        fx.autopilot();
      });
      return stranded.length;
    },
    setMachineLimits(machineId, input) {
      const { reset, ...patch } = input;
      const current = machineLimitsOf(machineId).limits;
      if (reset) {
        core.write((fx) => {
          repos.machines.setAutopilotLimits(machineId, null);
          fx.autopilot();
        });
        return machineLimitsOf(machineId);
      }
      const next = AutopilotLimitsSchema.safeParse({
        ...current,
        ...patch,
        quietHours: { ...current.quietHours, ...patch.quietHours },
      });
      if (!next.success) throw new AppError("VALIDATION", "Invalid Autopilot limits", next.error.issues);
      core.write((fx) => {
        repos.machines.setAutopilotLimits(machineId, next.data);
        fx.autopilot();
      });
      return { limits: next.data, own: true };
    },
    machineConfig(machineId) {
      const engine = loadAutopilotEngine(repos);
      const { limits } = machineLimitsOf(machineId);
      const instanceOf = new Map(repos.machines.all().map((m) => [m.id, m.instanceId]));
      const custom = repos.autopilotCustom.all();
      const pinnedHere = custom.filter((c) => c.machineId === machineId).map((c) => `custom:${c.id}`);
      const pinnedProjects = [...new Set(pinnedHere.flatMap((key) => enabledProjects(key)))];
      return {
        paused: loadAutopilotStatus(repos).paused,
        engine: { ...engine, ...limits },
        settings: repos.autopilotSettings.all(),
        custom: custom.map((c) => ({
          ...c,
          machineId: c.machineId ? (instanceOf.get(c.machineId) ?? null) : null,
        })),
        autoPaused: repos.autopilotAutoPauses
          .paused()
          .map((p) => ({ automation: p.automation, projectId: p.projectId })),
        variables: {
          // Read here, not through the settings service, which reads this one.
          board: AutomationVariables.catch([]).parse(repos.settings.get("automationVariables") ?? []),
          projects: Object.fromEntries(
            repos.projects
              .list()
              .filter((p) => p.variables.length > 0)
              .map((p) => [p.id, p.variables]),
          ),
        },
        pinnedProjects,
        // What the pinned automations did here, so the machine doesn't do a slot or a check item again.
        history: pinnedHere.flatMap((key) =>
          pinnedProjects.flatMap((projectId) =>
            repos.autopilotRuns
              .forProjectAutomation(projectId, key, PINNED_HISTORY)
              // Its own runs it has: sending them would change the config after every run.
              .filter((run) => !run.dryRun && run.finishedAt !== null && run.taskId === null)
              .filter((run) => run.machine?.id !== machineId)
              .map(({ machine: _machine, ...run }) => run),
          ),
        ),
        // Task-less runs of the automations pinned to it retried here lately, its own or the history it was sent: it
        // retires them too, so its engine acts on the work again.
        retried: repos.autopilotRuns
          .retriedTaskless(pinnedHere, new Date(core.now().getTime() - RETRY_SYNC_MS).toISOString())
          .map((run) => run.id),
      };
    },
    keepFromMachine(run, machine) {
      const kept = core.write((fx) => {
        const before = repos.autopilotRuns.get(run.id);
        // A run is the board's own when it has no machine: one with the same id here was never this machine's.
        if (before && before.machine?.id !== machine.id) return null;
        const taskId = run.taskId && repos.tasks.get(run.taskId) ? run.taskId : null;
        const projectId = run.projectId && repos.projects.get(run.projectId) ? run.projectId : null;
        let next: AutopilotRun = { ...run, taskId, projectId, machine };
        if (before) {
          // Kept as history when it arrived (below): it stays so while the machine reports it under the same key.
          if (isRetried(before.dedupeKey) && unretiredKey(before.dedupeKey) === run.dedupeKey) {
            next = { ...next, dedupeKey: before.dedupeKey };
          }
          repos.autopilotRuns.update(next);
        } else {
          const holder = repos.autopilotRuns.byKey(run.automation, run.dedupeKey, run.dryRun);
          if (holder && AUTOPILOT_ACTIVE_STATUSES.includes(holder.status)) {
            // A run of the board's is doing the same work now: it is never retired under the run that is working.
            // A start handed to a machine gives up its key first (startOn.ts), so this is only a run gone astray.
            next = { ...next, dedupeKey: retiredKey(next) };
          } else if (holder) {
            // The board tried the same work before handing the task over (a start that failed, say): the machine has
            // done it since, so the board's run becomes history, as a retry would make it.
            repos.autopilotRuns.update({ ...holder, dedupeKey: retiredKey(holder), updatedAt: nowIso() });
          }
          repos.autopilotRuns.insert(next);
        }
        if (taskId) fx.task(taskId);
        fx.autopilot();
        return {
          next,
          newlyFailed: next.status === "failed" && before?.status !== "failed",
        };
      });
      if (kept?.newlyFailed) autoPauseAfter(kept.next);
    },
    adopt(run, projectId) {
      const at = nowIso();
      const adopted: AutopilotRun = {
        ...run,
        projectId,
        // The board's key is the board's: a run it retries arrives under a new id with the same key.
        dedupeKey: `${ADOPTED_PREFIX}${run.id}`,
        status: "running",
        dryRun: false,
        error: null,
        needsAttention: false,
        dismissedAt: null,
        finishedAt: null,
        startedAt: run.startedAt ?? at,
        updatedAt: at,
      };
      core.write((fx) => {
        if (repos.autopilotRuns.get(run.id)) repos.autopilotRuns.update(adopted);
        else repos.autopilotRuns.insert(adopted);
        fx.autopilot();
      });
      return adopted;
    },
    adopted(runId) {
      const run = repos.autopilotRuns.get(runId);
      return run?.dedupeKey.startsWith(ADOPTED_PREFIX) ? run : null;
    },
    settle(runId, status, patch) {
      const at = nowIso();
      core.write((fx) => {
        const run = repos.autopilotRuns.get(runId);
        if (!run) return;
        repos.autopilotRuns.update({
          ...run,
          ...patch,
          error: patch.error ?? null,
          status,
          finishedAt: at,
          updatedAt: at,
        });
        fx.autopilot();
      });
    },
    recover() {
      // A run replayed from a machine is that machine's to end: its restart wasn't this one.
      const stranded = repos.autopilotRuns.withStatus(AUTOPILOT_ACTIVE_STATUSES).filter((r) => !r.machine);
      const reattach: AutopilotRecovery["reattach"] = [];
      if (stranded.length === 0) return { ended: 0, reattach };
      const strandedIds = new Set(stranded.map((r) => r.id));
      core.write((fx) => {
        const at = nowIso();
        for (const run of stranded) {
          const error = `${BOARD_RESTARTED_ERROR} while this run was going`;
          // A run the board sent here is the board's to report: it fails it when this runner no longer knows the job.
          if (run.dedupeKey.startsWith(ADOPTED_PREFIX)) {
            repos.autopilotRuns.update({ ...run, status: "failed", error, finishedAt: at, updatedAt: at });
            continue;
          }
          const onMachine = run.taskId ? repos.holds.get(run.taskId) : null;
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
            const name = repos.machines.get(onMachine.machineId)?.name ?? "the machine";
            const waiting: AutopilotRun = {
              ...run,
              detail: `Re-attaching to ${name} after a board restart`,
              updatedAt: at,
            };
            repos.autopilotRuns.update(waiting);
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
          const failed: AutopilotRun = {
            ...run,
            status: "failed",
            error: onMachine
              ? `${error}. It ran on ${repos.machines.get(onMachine.machineId)?.name ?? "a machine"}, where its agent may still be working: look at the task before retrying`
              : error,
            needsAttention: run.taskId !== null,
            finishedAt: at,
            updatedAt: at,
          };
          repos.autopilotRuns.update(failed);
          written(failed);
          logRun(fx, failed);
          notifyEnded(failed);
        }
        fx.autopilot();
      });
      return { ended: stranded.length - reattach.length, reattach };
    },
    retireUnstarted(runId) {
      const run = runOf(runId);
      if (!AUTOPILOT_ACTIVE_STATUSES.includes(run.status)) {
        throw new AppError("CONFLICT", `Run ${runId} is ${run.status}, not going`);
      }
      const error = `${BOARD_RESTARTED_ERROR} before this run reached the machine`;
      if (!restartedBefore(run)) {
        return core.write((fx) => {
          const retired = retireRestarted(fx, run, error, nowIso());
          fx.autopilot();
          return retired;
        });
      }
      // The same work was cut short by a restart before: a run that restarts the board itself mustn't loop.
      const at = nowIso();
      return save(
        { ...run, status: "failed", error, needsAttention: run.taskId !== null, finishedAt: at, updatedAt: at },
        { log: true },
      );
    },
    requestRun(automation, projectId) {
      const key = requestKey(automation, projectId);
      const waiting = runRequest(automation, projectId);
      if (waiting) return waiting;
      const at = nowIso();
      requests.set(key, at);
      core.write((fx) => fx.autopilot());
      return at;
    },
    runRequest,
    clearRunRequest(automation, projectId) {
      requests.delete(requestKey(automation, projectId));
    },
  };
}
