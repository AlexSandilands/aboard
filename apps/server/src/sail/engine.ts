import { SAIL_ACTOR, clockTime, taskLabel, type SailEngineSettings, type SailRun, type Project } from "@repo/contracts";
import type { EventBus } from "../bus.ts";
import { rateLimitOf, type RateLimitHit } from "../integrations/gitHost.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../integrations/gitHosts.ts";
import type { HeldFreshness } from "../integrations/fleet/freshness.ts";
import { elapsed, logInfo, messageOf } from "../integrations/util.ts";
import type { Logger } from "../integrations/util.ts";
import { asRequester } from "../services/requester.ts";
import type { Services } from "../services/types.ts";
import { agentHold, machineAgentHold } from "./limits.ts";
import type { Placement } from "./placement.ts";
import { sendReminders } from "./reminders.ts";
import {
  NO_BASE_MERGE_CHECK,
  NO_RUNNER,
  MachineWaitError,
  RunAbandonedError,
  type ActionResult,
  type Automation,
  type AutomationConfig,
  type BaseMergeCheck,
  type Candidate,
  type Runner,
  type RunPatch,
} from "./types.ts";

export const SAIL_TICK_MS = 60_000;
const DEFAULT_BOARD_URL = "http://127.0.0.1:5317";
/** Board events come in bursts (a move publishes several); one pass after the burst is enough. */
export const SAIL_DEBOUNCE_MS = 1_000;
/** Background actions that aren't agents (shell commands, scripts) going at once; the rest wait for a later pass. */
export const SAIL_BACKGROUND_MAX = 4;
/** How long a run deferred for a rate limit waits when the host didn't say when the limit resets. */
export const RATE_LIMIT_FALLBACK_MS = 10 * 60_000;
/** A pass this long after a rate limit's reset, so the host's clock and ours needn't agree to the second. */
const RESET_SLACK_MS = 5_000;

const IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "task.detail_changed",
  "labels.colors_changed",
  "notification.created",
  "notifications.changed",
]);

export interface SailEngine {
  /** One pass over every automation; resolves when the pass is done (agent runs it started may still be going). */
  pass(): Promise<void>;
  /** Resolves when no pass and no action is in flight. */
  idle(): Promise<void>;
  start(): void;
  /** Stops new passes; actions already going finish. */
  stop(): void;
}

/**
 * Runs the Sail automations (docs/features/sail.md): after board events and every minute, each automation
 * that is on somewhere checks the board, and each candidate that has no run for its dedupe key yet is recorded and
 * acted on, within pause, quiet hours, the concurrency cap and the daily caps.
 */
export function createSailEngine(deps: {
  services: () => Services;
  bus: EventBus;
  runner?: Runner;
  gitHosts?: GitHostActions;
  /** A machine's check of how a PR's head moved, for Review PRs (`pr.baseMergeCheck`). */
  baseMergeCheck?: BaseMergeCheck;
  /** The repository a project's folder pushes to (its `origin`), for checks that read the git host. */
  repoOf?: (project: Project) => Promise<{ host: string; repo: string } | null>;
  /** Where the user opens the board; actions put it in agent prompts. */
  boardUrl?: () => string;
  /** A run ended, so the board can show its headless session as finished or failed at once. */
  runEnded?: (run: SailRun) => void;
  /**
   * Which automations run on this server and which candidates are its own (sail/placement.ts): a board leaves
   * the tasks a machine holds to that machine's Sail, and a runner acts only on those. Everything when unset.
   */
  placement?: Placement;
  /** Whether this server sends the quiet-task and waiting-thread reminders: a board does, a runner leaves them to it. */
  reminders?: boolean;
  /**
   * Whether the board's copy of each machine's held tasks is current (integrations/fleet/freshness.ts): told when
   * the engine's ticks show the board slept, asked before anything judges a held task. Everything is current unset.
   */
  freshness?: HeldFreshness;
  now?: () => Date;
  debounceMs?: number;
  tickMs?: number;
  log?: Logger;
}): SailEngine {
  const runner = deps.runner ?? NO_RUNNER;
  const gitHosts = deps.gitHosts ?? NO_GIT_HOSTS;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const inFlight = new Set<Promise<void>>();
  let background = 0;
  let passing: Promise<void> | null = null;
  let again = false;
  let own = 0;
  let timer: NodeJS.Timeout | null = null;
  let lastPassAt: number | null = null;
  const tickMs = deps.tickMs ?? SAIL_TICK_MS;
  /** A held task can be judged here: the board's copy of it is current, or it isn't held. */
  const judgeable = (task: { hold?: { machineId: string } | null }): boolean =>
    !task.hold || !deps.freshness || deps.freshness.settled(task.hold.machineId);
  let debounce: NodeJS.Timeout | null = null;
  let unsubscribe: (() => void) | null = null;
  /** A pass at the next rate limit reset, so held work starts then rather than at the next tick. */
  let resetTimer: { at: number; timer: NodeJS.Timeout } | null = null;

  /**
   * Runs one of the engine's own writes. Events published meanwhile are its own and start no pass: dedupe keys
   * already stop an action's change from acting again, this only saves the pass.
   */
  const self = <T>(fn: () => T): T => {
    own += 1;
    try {
      return fn();
    } finally {
      own -= 1;
    }
  };

  const schedule = () => {
    if (!unsubscribe) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      void pass();
    }, deps.debounceMs ?? SAIL_DEBOUNCE_MS);
  };

  /** Tells the listener, which must never change how the run ended. */
  const ended = (run: SailRun) => {
    try {
      deps.runEnded?.(run);
    } catch (error) {
      log.warn(`[sail] run-ended listener failed: ${messageOf(error)}`);
    }
  };

  /** How a run is named in the log: its automation, id and task, never its prompt. */
  const runLabel = (s: Services, run: SailRun): string => {
    if (!run.taskId) return `${run.automation} run ${run.id}`;
    let task = run.taskId;
    try {
      task = taskLabel(s.tasks.summary(run.taskId));
    } catch {
      // Gone meanwhile: its id says enough.
    }
    return `${run.automation} run ${run.id} for ${task}`;
  };

  /** One line for how a run ended: its state, how long it took, its session and cost. */
  const logEnded = (s: Services, run: SailRun, startedAt: number) => {
    const extras = [
      run.sessionId ? `session ${run.sessionId}` : null,
      run.costUsd !== null ? `$${run.costUsd.toFixed(2)}` : null,
      run.error ? run.error.slice(0, 200) : null,
    ].filter(Boolean);
    const tail = extras.length > 0 ? ` (${extras.join(", ")})` : "";
    logInfo(log, "sail", `${runLabel(s, run)} ${run.status} after ${elapsed(Date.now() - startedAt)}${tail}`);
  };

  const act = async (
    automation: Automation,
    run: SailRun,
    candidate: Candidate,
    config: AutomationConfig,
    /** Whether the automation is still on where the run was recorded: asked before its agent is sent or started. */
    stillOn: () => boolean,
  ) => {
    const s = deps.services();
    const startedAt = Date.now();
    try {
      const started = self(() => s.sail.start(run.id));
      logInfo(log, "sail", `${runLabel(s, run)} started`);
      const update = (patch: RunPatch) => {
        self(() => s.sail.update(run.id, patch));
      };
      // The action's synchronous part counts as the engine's own write; changes it makes after an await don't.
      const requester = { kind: "automation" as const, id: automation.key, name: automation.title };
      const perform = () =>
        automation.act(candidate, {
          services: s,
          // Turned off, paused or put in Preview meanwhile: an agent still on its way doesn't start
          // (fleet.md#the-dispatch-fence), whatever the automation asks itself.
          runner: {
            start: (request) => {
              const stillWanted = () => stillOn() && (request.stillWanted?.() ?? true);
              return runner.start({ ...request, stillWanted }, update);
            },
          },
          gitHosts,
          baseMergeCheck: deps.baseMergeCheck ?? NO_BASE_MERGE_CHECK,
          engine: s.sail.engine(),
          boardUrl: deps.boardUrl?.() ?? DEFAULT_BOARD_URL,
          config,
          run: started,
          actor: SAIL_ACTOR,
          update,
          stillWanted: stillOn,
        });
      const result = await self(() => asRequester(requester, perform));
      const finished = self(() => s.sail.finish(run.id, result));
      logEnded(s, finished, startedAt);
      ended(finished);
    } catch (error) {
      // The host's API limit ran out: put the work off until it resets, unflagged (nobody needs to do anything).
      const limit = rateLimitOf(error);
      if (limit) {
        try {
          const deferred = self(() => s.sail.finish(run.id, rateLimitDeferral(run, limit, now(), gitHosts)));
          logEnded(s, deferred, startedAt);
          ended(deferred);
          wakeAt(Date.parse(String(deferred.output?.retryAt)));
          return;
        } catch (finishError) {
          log.warn(`[sail] couldn't record ${automation.key} deferring: ${messageOf(finishError)}`);
          return;
        }
      }
      // Stopped on purpose (fleet.md#stopping-a-running-task): nothing for anyone to look at.
      if (error instanceof RunAbandonedError) {
        try {
          const summary = `Stopped: ${error.message}`;
          const stopped = self(() => s.sail.finish(run.id, { status: "skipped", summary }));
          logEnded(s, stopped, startedAt);
          ended(stopped);
        } catch (finishError) {
          log.warn(`[sail] couldn't record ${automation.key} stopping: ${messageOf(finishError)}`);
        }
        return;
      }
      // The machine can't take it yet (another run works in the project's plain folder): nothing failed, and the key is
      // given up so a later pass starts it.
      if (error instanceof MachineWaitError) {
        try {
          const waits = self(() =>
            s.sail.finish(run.id, { status: "skipped", release: true, summary: `Waits: ${error.message}` }),
          );
          logEnded(s, waits, startedAt);
          ended(waits);
        } catch (finishError) {
          log.warn(`[sail] couldn't record ${automation.key} waiting: ${messageOf(finishError)}`);
        }
        return;
      }
      try {
        const failed = self(() =>
          s.sail.finish(run.id, {
            status: "failed",
            error: messageOf(error),
            needsAttention: run.taskId !== null,
          }),
        );
        logEnded(s, failed, startedAt);
        ended(failed);
      } catch (finishError) {
        // The run went with its task (deleted meanwhile); nothing is left to record it on.
        log.warn(`[sail] couldn't record ${automation.key} failing: ${messageOf(finishError)}`);
      }
    }
  };

  /** Starts the action without waiting for it; agent runs are long. */
  const launch = (
    automation: Automation,
    run: SailRun,
    candidate: Candidate,
    config: AutomationConfig,
    stillOn: () => boolean,
  ) => {
    const counted = Boolean(automation.background) && !automation.needsAgent;
    if (counted) background += 1;
    const done = act(automation, run, candidate, config, stillOn).finally(() => {
      inFlight.delete(done);
      if (counted) background -= 1;
      // A finished agent run or background action frees a slot that held candidates are waiting for.
      if (automation.needsAgent || counted) schedule();
    });
    inFlight.add(done);
    return done;
  };

  /** Starts a pass just after `at` (a rate limit's reset), unless one is already set for no later. */
  const wakeAt = (at: number) => {
    if (!unsubscribe || !Number.isFinite(at)) return;
    if (resetTimer && resetTimer.at <= at && resetTimer.at > now().getTime()) return;
    if (resetTimer) clearTimeout(resetTimer.timer);
    const handle = setTimeout(
      () => {
        resetTimer = null;
        void pass();
      },
      Math.max(0, at - now().getTime()) + RESET_SLACK_MS,
    );
    handle.unref?.();
    resetTimer = { at, timer: handle };
  };

  const runAutomation = async (
    s: Services,
    automation: Automation,
    engine: SailEngineSettings,
    at: Date,
    held: ReadonlyMap<string, string>,
  ) => {
    const board = s.sail.resolve(automation, null);
    // A project is looked at where it is on, and where one of its epics is: the check returns every task of the
    // project there, and the per-task resolve below keeps the ones the epic's setting reaches.
    const withEpicOn = s.sail.projectsWithEpicOn(automation);
    const withEpicLive = s.sail.projectsWithEpicOn(automation, true);
    const projects = s.projects
      .list()
      .filter((project) => deps.placement?.looksAt?.(automation, project.id) ?? true)
      .map((project) => ({ project, resolved: s.sail.resolve(automation, project.id) }))
      .flatMap(({ project, resolved }) =>
        (resolved.enabled || withEpicOn.has(project.id)) &&
        resolved.config &&
        // Paused there after failing in a row: not even its check runs (a custom one's script) until resumed.
        !s.sail.isAutoPaused(automation.key, project.id)
          ? [
              {
                project,
                config: resolved.config,
                dryRun: engine.dryRun || !((resolved.enabled && !resolved.preview) || withEpicLive.has(project.id)),
              },
            ]
          : [],
      );
    const boardConfig = board.enabled ? board.config : null;
    if (projects.length === 0 && !boardConfig) return;
    // A check that is only previewing anywhere it looks hears so, as it would under Preview everything.
    const allDry = projects.every((p) => p.dryRun) && (!boardConfig || engine.dryRun || board.preview);

    // Settings are read once per project and epic, not per candidate: a Done column can hold many.
    const resolutions = new Map<string, ReturnType<typeof s.sail.resolve>>();
    const resolveFor = (projectId: string, epicId: string | null) => {
      const key = `${projectId}:${epicId ?? ""}`;
      let resolved = resolutions.get(key);
      if (!resolved) {
        resolved = s.sail.resolve(automation, projectId, epicId);
        resolutions.set(key, resolved);
      }
      return resolved;
    };

    const candidates = await automation.check({
      services: s,
      engine: allDry && !engine.dryRun ? { ...engine, dryRun: true } : engine,
      now: at,
      projects,
      board: boardConfig,
      clock: now,
      wake: schedule,
      gitHosts,
      repoOf: deps.repoOf ?? (() => Promise.resolve(null)),
      ...(deps.placement?.reviewsOthersIn
        ? { reviewsOthersIn: (projectId: string) => deps.placement!.reviewsOthersIn!(projectId) }
        : {}),
      ...(deps.placement?.handsOver ? { handsOver: (taskId: string) => deps.placement!.handsOver!(taskId) } : {}),
      ...(deps.placement?.handsOverByRoom ? { handsOverByRoom: true } : {}),
      ...(deps.placement?.picksFor
        ? {
            picksFor: (taskId: string, roomOf: (machineId: string) => number) =>
              deps.placement!.picksFor!(taskId, roomOf),
          }
        : {}),
      ...(deps.placement
        ? {
            ownsTask: (taskId: string) => deps.placement!.owns({ dedupeKey: "", summary: "", taskId }, automation),
          }
        : {}),
    });
    for (const found of candidates) {
      let candidate = found;
      // A task's run belongs to the task's project and epic, whatever the check said, so their switches apply.
      let epicId: string | null = null;
      // Its task is held, and the board's copy of it isn't current yet.
      let stale = false;
      if (candidate.taskId) {
        let task: {
          projectId: string;
          kind: string;
          parent: { id: string } | null;
          hold?: { machineId: string } | null;
        };
        try {
          task = s.tasks.summary(candidate.taskId);
        } catch {
          continue;
        }
        candidate = { ...candidate, projectId: task.projectId };
        stale = !judgeable(task);
        // A candidate that is an epic card (today only Auto-archive's) is resolved on the epic itself.
        epicId = task.kind === "epic" ? found.taskId! : (task.parent?.id ?? null);
      }
      // Another server's to act on (a task a machine holds, or one this runner doesn't): not even previewed here.
      if (deps.placement && !deps.placement.owns(candidate, automation)) continue;
      // A held task the board acts on itself (its machine runs no Sail) waits for its machine's log after a wake,
      // as the reminders do: unrecorded, so the pass after it has been read acts on what the machine logged.
      if (stale) continue;
      const projectId = candidate.projectId ?? null;
      if (projectId && s.sail.isAutoPaused(automation.key, projectId)) continue;
      // Only where the automation is on: a check may return more than it was asked for.
      const resolved = projectId ? resolveFor(projectId, epicId) : board;
      const config = resolved.enabled ? resolved.config : null;
      if (!config) continue;
      if (s.sail.status().paused) return;
      // Judged on every task in the project: held ones wait for their machine's log after a wake (unrecorded, so the
      // next pass after it has been read runs it).
      if (automation.judgesHeldTasks && projectId && !s.tasks.summaries({ projectId }).every((t) => judgeable(t))) {
        continue;
      }
      // Preview everything, or Preview where this candidate's task (or project, or the board) resolves.
      if (engine.dryRun || resolved.preview) {
        if (!s.sail.hasRun(automation.key, candidate.dedupeKey, true)) {
          self(() => s.sail.record({ automation: automation.key, candidate, dryRun: true }));
        }
        continue;
      }
      if (s.sail.hasRun(automation.key, candidate.dedupeKey, false)) continue;
      // Its host's API limit ran out: unrecorded, so the first pass after the reset starts it.
      if (candidate.gitHost && held.has(candidate.gitHost.toLowerCase())) continue;
      // Held candidates aren't recorded: a later pass picks them up once there is room.
      // Sent to a machine, or going there with its task, it is that machine's: its limits and its clock hold it.
      const sentTo = deps.placement?.sendsTo?.(candidate, automation) ?? null;
      const ranOn = sentTo ? null : (deps.placement?.countsOn?.(candidate, automation) ?? null);
      const agent = (automation.needsAgent && !candidate.startsNoAgent) || ranOn !== null;
      const on = sentTo?.id ?? ranOn;
      if (agent && (on ? machineAgentHold(s, on, at) : agentHold(s, engine, at))) continue;
      if (automation.background && !automation.needsAgent && background >= SAIL_BACKGROUND_MAX) continue;
      const run = self(() =>
        s.sail.record({
          automation: automation.key,
          candidate,
          dryRun: false,
          sentTo,
          ranOn,
          startsAgent: automation.needsAgent,
        }),
      );
      if (!run) continue;
      const stillOn = () => {
        const current = deps.services();
        if (current.sail.status().paused || current.sail.engine().dryRun) return false;
        if (projectId && current.sail.isAutoPaused(automation.key, projectId)) return false;
        const resolvedNow = current.sail.resolve(automation, projectId, epicId);
        return resolvedNow.enabled && !resolvedNow.preview;
      };
      const done = launch(automation, run, candidate, config, stillOn);
      // Quick board changes run one after another; agent runs and slow actions (shell commands, scripts) go on in
      // the background.
      if (!automation.needsAgent && !automation.background) await done;
    }
  };

  const runPass = async (): Promise<void> => {
    const s = deps.services();
    const at = now();
    // Passes come at least every tick while the board is awake; a longer gap is a suspend (or a pass that ran long,
    // which only makes held tasks wait a round for their machine's log).
    if (lastPassAt !== null && at.getTime() - lastPassAt > 2 * tickMs) deps.freshness?.woke(at);
    lastPassAt = at.getTime();
    // Reminders only tell the user something, so Pause Sail doesn't hold them back (notifications.ts has quiet hours).
    // Dry run does: it promises to change nothing, and a reminder sends a notification and writes a note.
    try {
      if (deps.reminders !== false && !s.sail.engine().dryRun) self(() => sendReminders(s, at, judgeable));
    } catch (error) {
      log.warn(`[sail] reminders failed: ${messageOf(error)}`);
    }
    if (s.sail.status().paused) return;
    const engine = s.sail.engine();
    // Work deferred for a rate limit is taken up again once it reset; until then its host holds new work.
    let held = new Map<string, string>();
    try {
      held = self(() => s.sail.releaseRateLimited(at));
    } catch (error) {
      log.warn(`[sail] couldn't release rate-limited runs: ${messageOf(error)}`);
    }
    for (const until of held.values()) wakeAt(Date.parse(until));
    for (const automation of s.sail.automations()) {
      if (deps.placement && !deps.placement.runsHere(automation)) continue;
      await runAutomation(s, automation, engine, at, held).catch((error: unknown) => {
        log.warn(`[sail] ${automation.key} failed: ${messageOf(error)}`);
      });
    }
  };

  const pass = (): Promise<void> => {
    if (passing) {
      // The board changed mid-pass; look again once it's done.
      again = true;
      return passing;
    }
    // Cleared in .finally, as in reviewFallbacks: a pass with nothing to await settles synchronously.
    passing = runPass().finally(() => {
      passing = null;
      if (again) {
        again = false;
        schedule();
      }
    });
    return passing;
  };

  return {
    pass,
    async idle() {
      for (;;) {
        const pending = [passing, ...inFlight].filter((p) => p !== null);
        if (pending.length === 0) return;
        await Promise.all(pending);
      }
    },
    start() {
      if (unsubscribe) return;
      unsubscribe = deps.bus.subscribe((event) => {
        // Notifications are the board telling the user something, not a change an automation could act on.
        if (own > 0 || IGNORED_EVENTS.has(event.type)) return;
        schedule();
      });
      timer = setInterval(() => void pass(), tickMs);
      schedule();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearInterval(timer);
      if (debounce) clearTimeout(debounce);
      if (resetTimer) clearTimeout(resetTimer.timer);
      timer = null;
      debounce = null;
      resetTimer = null;
    },
  };
}

/**
 * How a run that hit a host's API rate limit ends: skipped and deferred until the reset (or RATE_LIMIT_FALLBACK_MS when
 * the host didn't say), with no flag. Its output keeps what the candidate left there, plus the host and the time.
 */
export function rateLimitDeferral(
  run: SailRun,
  limit: RateLimitHit,
  at: Date,
  gitHosts: Pick<GitHostActions, "definitionFor">,
): ActionResult {
  const reset = limit.resetAt ? Date.parse(limit.resetAt) : NaN;
  const retryAt = new Date(reset > at.getTime() ? reset : at.getTime() + RATE_LIMIT_FALLBACK_MS).toISOString();
  const label = gitHosts.definitionFor(limit.host).label;
  return {
    status: "skipped",
    deferred: "rate_limited",
    summary: `${run.summary}: waiting for ${label}'s API rate limit on ${limit.host} to reset at ${clockTime(retryAt)}`,
    output: { ...run.output, rateLimitedHost: limit.host.toLowerCase(), retryAt },
  };
}
