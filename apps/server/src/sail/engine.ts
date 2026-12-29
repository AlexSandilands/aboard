import { SAIL_ACTOR, clockTime, taskLabel, type SailEngineSettings, type SailRun, type Project } from "@repo/contracts";
import type { EventBus } from "../bus.ts";
import { rateLimitOf, type RateLimitHit } from "../integrations/git/gitHost.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../integrations/git/gitHosts.ts";
import type { HeldFreshness } from "../fleet/cortex/freshness.ts";
import { elapsed, logInfo, messageOf } from "../integrations/util.ts";
import type { Logger } from "../integrations/util.ts";
import { track } from "../integrations/loopMonitor.ts";
import { takingTurns } from "../pieces.ts";
import { asRequester } from "../services/requester.ts";
import type { Services } from "../services/types.ts";
import { agentsFull, machineAgentsFull } from "./limits.ts";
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
/** No timer is set for longer: a pass nearer the time sets it (and Node fires one of over 24 days at once). */
const WAKE_WITHIN_MS = 24 * 60 * 60_000;

const IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "task.detail_changed",
  "labels.colors_changed",
  "notification.created",
  "notifications.changed",
  "stats.changed",
]);

export interface SailEngine {
  /** One pass over every automation; resolves when the pass is done (agent runs it started may still be going). */
  pass(): Promise<void>;
  /** Resolves when no pass and no action is in flight. */
  idle(): Promise<void>;
  /** Asks for a pass soon, for something the board knows now that no board event tells (a PR read that changed nothing). */
  wake(): void;
  start(): void;
  /** Stops new passes; actions already going finish. */
  stop(): void;
}

/**
 * Runs the Sail automations (docs/features/sail.md): after board events and every minute, each automation
 * that is on somewhere checks the board, and each candidate that has no run for its dedupe key yet is recorded and
 * acted on, within pause and the limit on agents at once.
 */
export function createSailEngine(deps: {
  services: () => Services;
  bus: EventBus;
  runner?: Runner;
  gitHosts?: GitHostActions;
  /** A machine's check of how a PR's head moved, for Review PRs (`pr.base-merge-check`). */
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
   * Whether the board's copy of each machine's held tasks is current (fleet/cortex/freshness.ts): told when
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
  /** A pass at the next time a wait is known to end (`wakeAt`), so what it holds goes on then, not at the next tick. */
  let wakeTimer: { at: number; timer: NodeJS.Timeout } | null = null;
  /** Since when each task that waits for a yes to start has waited as it is now (`sendReminders`). */
  const startSeen = new Map<string, number>();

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
      void passByItself();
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
          wakeAt(Date.parse(String(deferred.output?.retryAt)) + RESET_SLACK_MS);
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

  /**
   * Starts a pass at `at`, unless it has passed or one is already set for no later. One timer is enough: every pass asks
   * again for each wait that still stands, so the pass the earliest starts sets the next. A pass judges every wait by when
   * it started, so one that ended while it ran gets a pass soon.
   */
  const wakeAt = (at: number) => {
    const time = now().getTime();
    if (!unsubscribe || !Number.isFinite(at) || at - time > WAKE_WITHIN_MS) return;
    if (at <= time) {
      if (lastPassAt !== null && at > lastPassAt) schedule();
      return;
    }
    if (wakeTimer && wakeTimer.at <= at) return;
    if (wakeTimer) clearTimeout(wakeTimer.timer);
    const handle = setTimeout(() => {
      wakeTimer = null;
      void passByItself();
    }, at - time);
    handle.unref?.();
    wakeTimer = { at, timer: handle };
  };

  const runAutomation = async (
    s: Services,
    automation: Automation,
    engine: SailEngineSettings,
    at: Date,
    held: ReadonlyMap<string, string>,
    /** Gives others their turn once the pass kept the thread long enough; null for a pass that isn't by itself. */
    turn: (() => Promise<boolean>) | null,
  ): Promise<"all" | "changed"> => {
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
                dryRun: !((resolved.enabled && !resolved.preview) || withEpicLive.has(project.id)),
              },
            ]
          : [],
      );
    const boardConfig = board.enabled ? board.config : null;
    if (projects.length === 0 && !boardConfig) return "all";
    // A check that is only previewing anywhere it looks hears so.
    const allDry = projects.every((p) => p.dryRun) && (!boardConfig || board.preview);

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
      engine,
      dryRun: allDry,
      now: at,
      projects,
      board: boardConfig,
      clock: now,
      wake: schedule,
      wakeAt,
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
    for (const [i, found] of candidates.entries()) {
      // A board that just got Auto-archive may have hundreds of tasks due. What the check found, and the settings read
      // since, stand while nobody else wrote anything; else the rest is for a pass that looks again.
      if (turn && i > 0) {
        const stamp = s.backup.changes();
        if ((await turn()) && (!unsubscribe || s.backup.changes() !== stamp)) return "changed";
      }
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
      // On its way to another board, which keeps it from changing: unrecorded too, for whichever board has it afterwards.
      if (candidate.taskId && s.projects.taskLockedForMove(candidate.taskId)) continue;
      // Only where the automation is on: a check may return more than it was asked for.
      const resolved = projectId ? resolveFor(projectId, epicId) : board;
      const config = resolved.enabled ? resolved.config : null;
      if (!config) continue;
      if (s.sail.status().paused) return "all";
      // Judged on every task in the project: held ones wait for their machine's log after a wake (unrecorded, so the
      // next pass after it has been read runs it).
      if (automation.judgesHeldTasks && projectId && !s.tasks.summaries({ projectId }).every((t) => judgeable(t))) {
        continue;
      }
      // In Preview where this candidate's task (or project, or the board) resolves.
      if (resolved.preview) {
        if (!s.sail.hasRun(automation.key, candidate.dedupeKey, true)) {
          self(() => s.sail.record({ automation: automation.key, candidate, dryRun: true }));
        }
        continue;
      }
      if (s.sail.hasRun(automation.key, candidate.dedupeKey, false)) continue;
      // Its host's API limit ran out: unrecorded, so the first pass after the reset starts it.
      if (candidate.gitHost && held.has(candidate.gitHost.toLowerCase())) continue;
      // Held candidates aren't recorded: a later pass picks them up once there is room.
      // Sent to a machine, or going there with its task, it is that machine's: its limit holds it.
      const sentTo = deps.placement?.sendsTo?.(candidate, automation) ?? null;
      const ranOn = sentTo ? null : (deps.placement?.countsOn?.(candidate, automation) ?? null);
      const agent = (automation.needsAgent && !candidate.startsNoAgent) || ranOn !== null;
      const on = sentTo?.id ?? ranOn;
      if (agent && (on ? machineAgentsFull(s, on, at) : agentsFull(s, engine, at))) continue;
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
        if (current.sail.status().paused) return false;
        if (projectId && current.sail.isAutoPaused(automation.key, projectId)) return false;
        const resolvedNow = current.sail.resolve(automation, projectId, epicId);
        return resolvedNow.enabled && !resolvedNow.preview;
      };
      const done = launch(automation, run, candidate, config, stillOn);
      // Quick board changes run one after another; agent runs and slow actions (shell commands, scripts) go on in
      // the background.
      if (!automation.needsAgent && !automation.background) await done;
    }
    return "all";
  };

  /** Lifts the automations' own pauses that are due by `at`, and wakes for the next one. */
  const liftPauses = (s: Services, at: Date) => {
    try {
      const next = self(() => s.sail.liftDuePauses(at));
      if (next) wakeAt(Date.parse(next));
    } catch (error) {
      log.warn(`[sail] couldn't lift the pauses that are due: ${messageOf(error)}`);
    }
  };

  const runPass = async (): Promise<void> => {
    const s = deps.services();
    const at = now();
    // Passes come at least every tick while the board is awake; a longer gap is a suspend (or a pass that ran long,
    // which only makes held tasks wait a round for their machine's log).
    if (lastPassAt !== null && at.getTime() - lastPassAt > 2 * tickMs) deps.freshness?.woke(at);
    lastPassAt = at.getTime();
    // Reminders only tell the user something, so Pause Sail doesn't hold them back.
    try {
      if (deps.reminders !== false)
        self(() => track("Sail: reminders", () => sendReminders(s, at, judgeable, wakeAt, startSeen)));
    } catch (error) {
      log.warn(`[sail] reminders failed: ${messageOf(error)}`);
    }
    // A pass over a large board takes a while: once it runs by itself, others get their turn between its parts.
    const turn = unsubscribe ? takingTurns() : null;
    let due = track("Sail: what is on", () => whatIsOn(s, at));
    if (!due) return;
    // Before the checks, so what a due pause held is looked at in this pass.
    liftPauses(s, at);
    for (const { key } of due.automations) {
      const automation = due.automations.find((a) => a.key === key);
      if (!automation || (deps.placement && !deps.placement.runsHere(automation))) continue;
      const { engine, held } = due;
      const look = () => runAutomation(s, automation, engine, at, held, turn);
      const looked = await track(`Sail: ${automation.key}`, look).catch((error: unknown) => {
        log.warn(`[sail] ${automation.key} failed: ${messageOf(error)}`);
        return "all" as const;
      });
      if (!turn) continue;
      if (looked === "changed") again = true;
      if (!(await turn()) && looked === "all") continue;
      // Stopped meanwhile, or paused, a limit changed or an automation deleted.
      if (!unsubscribe) return;
      due = track("Sail: what is on", () => whatIsOn(s, at));
      if (!due) return;
    }
    // Again for a pause this pass made.
    liftPauses(s, at);
  };

  /** What a pass goes by, and the automations there are; null while Sail is paused. */
  const whatIsOn = (s: Services, at: Date) => {
    if (s.sail.status().paused) return null;
    const engine = s.sail.engine();
    // Work deferred for a rate limit is taken up again once it reset; until then its host holds new work.
    let held = new Map<string, string>();
    try {
      held = self(() => s.sail.releaseRateLimited(at));
    } catch (error) {
      log.warn(`[sail] couldn't release rate-limited runs: ${messageOf(error)}`);
    }
    for (const until of held.values()) wakeAt(Date.parse(until) + RESET_SLACK_MS);
    return { engine, held, automations: s.sail.automations() };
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

  /** The passes the engine starts itself: with the board read first, a few tasks at a time. */
  const passByItself = async (): Promise<void> => {
    try {
      await track("Sail: reading the board", () => deps.services().tasks.readAhead());
    } catch (error) {
      // Its board was closed meanwhile; anything else each automation meets, and says, by itself.
      if (unsubscribe) log.warn(`[sail] couldn't read the board ahead: ${messageOf(error)}`);
    }
    if (unsubscribe) await pass();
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
    wake: schedule,
    start() {
      if (unsubscribe) return;
      unsubscribe = deps.bus.subscribe((event) => {
        // Notifications are the board telling the user something, not a change an automation could act on.
        if (own > 0 || IGNORED_EVENTS.has(event.type)) return;
        if (event.type === "fleet.changed" && event.onlyShown) return;
        schedule();
      });
      timer = setInterval(() => void passByItself(), tickMs);
      schedule();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearInterval(timer);
      if (debounce) clearTimeout(debounce);
      if (wakeTimer) clearTimeout(wakeTimer.timer);
      timer = null;
      debounce = null;
      wakeTimer = null;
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
