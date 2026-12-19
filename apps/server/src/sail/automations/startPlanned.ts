import {
  taskLabel,
  SAIL_ACTIVE_STATUSES,
  SAIL_START_PLANNED,
  ReviewSkillRef,
  activeWorkingBranch,
  isUnapproved,
  runAgentWorking,
  ranWhere,
  taskHandoffPrompt,
  type SailField,
  type TaskSummary,
} from "@repo/contracts";
import { z } from "zod";
import { messageOf } from "../../integrations/util.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import type { Services } from "../../services/types.ts";
import { RUNNER_DEFAULTS, RUNNER_OPTION_SHAPE, runnerFields } from "../runnerOptions.ts";
import { machineThreadsSeen, machineWorkingAgents, roomOnMachine, STARTS_AGENTS } from "../limits.ts";
import {
  defineAutomation,
  MachineWaitError,
  RunAbandonedError,
  type ActionResult,
  type Candidate,
  type RunnerResult,
} from "../types.ts";
import { heldSkillText } from "./skillText.ts";

export { SAIL_START_PLANNED };

/** How often a started run looks at whether the agent has moved the task out of Planned. */
export const START_POLL_MS = 5_000;

const ConfigSchema = z.object({
  ...RUNNER_OPTION_SHAPE,
  /** The skill the agent is told to implement with; the built-in entry is the board's own workflow. */
  skill: ReviewSkillRef,
  /** The branch the agent's worktree starts from; blank is the default branch. */
  baseRef: z.string(),
  /** How long the agent has to move the task out of Planned before the run counts as not started. */
  graceMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60),
});
type Config = z.infer<typeof ConfigSchema>;

const DEFAULTS: Config = {
  ...RUNNER_DEFAULTS,
  skill: { source: "builtin" },
  baseRef: "",
  graceMinutes: 15,
};

const FIELDS: SailField[] = [
  {
    key: "skill",
    label: "Implement skill",
    tier: "essential",
    kind: "skill",
    builtinLabel: "Default workflow",
    help: "What the agent follows to do the work.",
    info: "The default is the board's own workflow, from the hand-off prompt.",
  },
  ...runnerFields("taskRun"),
  {
    key: "baseRef",
    label: "Start from",
    kind: "text",
    placeholder: "The default branch",
    help: "The branch the agent's worktree starts from. Blank is the project's default branch.",
  },
  {
    key: "graceMinutes",
    label: "Start grace period",
    kind: "number",
    min: 1,
    max: 1440,
    unit: "minutes",
    help: "A task still in Planned after this long is flagged.",
    info: "The agent moves the task to In Progress itself; one that hasn't by then is flagged.",
  },
];

/** Why a task can't be started, or null when it can. The same rules decide the candidates and re-check them. */
export function notStartable(task: TaskSummary): string | null {
  if (task.kind === "epic") return "it's an epic";
  if (task.manual) return "it's a manual task";
  if (task.archivedAt !== null) return "it's archived";
  if (task.status !== "planned") return "it's no longer in Planned";
  if (task.sail !== true) return "its Sail flag isn't On";
  // A machine holding a task that is still in Planned took it when a start went there and then didn't get going (the
  // run failed, or the agent never moved it). Starting it again sends the run to that machine (remoteWork.runner), so it
  // is startable like any other; once the agent has moved it, it is no longer in Planned.
  if (task.progress.total === 0) return "it has no plan";
  if (task.blocked) return "it's blocked by unfinished tasks";
  if (isUnapproved(task)) return "it needs approval";
  return null;
}

/** Appended to the work prompt: nobody is there to answer, and where the agent's own skill comes from. */
function unattendedNote(skill: ReviewSkillRef, text: string | null): string {
  const lines = [
    "",
    "You were started by Sail and nobody is watching this session, so you can't ask the user anything, " +
      "the Sail flag included. First move the task to in_progress with move_task, even if you then have to " +
      "stop; Sail reads a task still in Planned as not started. If you need an answer, mark the current step " +
      "blocked with a note saying what you need, and stop. Move the task to review when the work is done.",
  ];
  if (skill.source !== "builtin") {
    lines.push(
      text === null
        ? `For how to implement the work, read the skill "${skill.name}" at ${skill.path} and follow it.`
        : `For how to implement the work, follow the skill "${skill.name}":\n\n${text}`,
    );
  }
  return lines.join("\n");
}

/**
 * How many agents Start planned and Task sessions started are still working. A headless run is a running run, which the engine counts
 * itself. A T3 or terminal run ends once its thread or terminal has started, so this counts the tasks (In Progress, In Review where the agent
 * runs its review loop, or still Planned when the thread hasn't moved them yet) whose latest such run began a
 * T3 thread or terminal session that is still busy: working, waiting on subagents, or waiting on the user, and not
 * settled or archived (`runAgentWorking`). A
 * snapshot only counts as evidence when the live poll took it after the run ended: the launch-time poll sees a thread
 * that hasn't run yet ("idle"). Without one, or when the poll stopped refreshing it, the thread counts for ten minutes
 * from the run's end or the snapshot. The slot frees when the thread idles, finishes, fails, settles or is archived, or
 * the task is Done, archived or back in Backlog. A run that failed at the grace period still counts: its thread may yet move
 * the task.
 */
export function workingAgents(services: Services, now: Date): number {
  const at = now.getTime();
  const open = (["planned", "in_progress", "review"] as const).flatMap((status) =>
    services.tasks.summaries({ status }),
  );
  return open.filter((task) => {
    // A task turned manual mid-run still counts: nothing stops its agent, so its slot is taken while the thread works.
    if (task.kind === "epic" || task.archivedAt !== null) return false;
    const run = services.sail
      .runsForTask(task.id, 20)
      .find((r) => STARTS_AGENTS.has(r.automation) && !r.dryRun && r.status !== "queued");
    // A run a machine's Sail made takes that machine's room, not this server's.
    return run && !run.machine ? runAgentWorking(task, run, at) : false;
  }).length;
}

/** One per entry into Planned, so moving a task out and back in is another try. */
const startKey = (task: TaskSummary) => `start:${task.id}:${task.statusChangedAt}`;

/** How many of a task's latest starts are looked at: one at a time ever goes, so a few will do. */
const START_RUNS_LOOKED_AT = 5;

/**
 * Another start of the task whose agent may still be at work: a Start planned run still queued or running, or one whose
 * T3 thread is still busy (its run ended once the thread was up), a machine's thread as of its latest word. A new entry
 * into Planned (In Progress and back) starts nothing beside it; it is tried once that agent is done. Dry runs and
 * attempts that launched nothing don't count, however many came after it.
 */
const startUnderWay = (services: Services, task: TaskSummary, at: number, except?: string): boolean => {
  const runs = services.sail
    .startsForTask(task.id, SAIL_START_PLANNED, START_RUNS_LOOKED_AT)
    .filter((r) => r.id !== except);
  if (runs.some((r) => SAIL_ACTIVE_STATUSES.includes(r.status))) return true;
  const seen = machineThreadsSeen(task, new Date(at));
  return runs.some((r) => runAgentWorking(seen, r, at));
};

/** The agent automations, whose runs take room. */
const agentKeys = (services: Services) =>
  services.sail
    .automations()
    .filter((a) => a.needsAgent)
    .map((a) => a.key);

/** Every agent Sail has at work on this server for a board: its runs, and the threads they started that still work. */
export const agentsAtWork = (services: Services, now: Date): number =>
  services.sail.usage(agentKeys(services), new Date(0).toISOString()).active + workingAgents(services, now);

/**
 * Whether Start planned would start `task` once there is room: it can be started, its attempt isn't spent, and the
 * automation is on for it, not in preview and not paused there.
 */
export function wouldStart(services: Services, task: TaskSummary): boolean {
  const { sail } = services;
  if (
    notStartable(task) !== null ||
    sail.hasRun(SAIL_START_PLANNED, startKey(task), false) ||
    startUnderWay(services, task, Date.now())
  ) {
    return false;
  }
  const self = sail.automations().find((a) => a.key === SAIL_START_PLANNED);
  const resolved = self && sail.resolve(self, task.projectId, task.parent?.id ?? null);
  return resolved?.enabled === true && !resolved.preview && !sail.isAutoPaused(SAIL_START_PLANNED, task.projectId);
}

/**
 * What the board has taken of a machine, as far as it knows: its runs and agents at work there, the tasks it handed it
 * that haven't started, and those on their way to it. `wanting` says whether it has more of its tasks to start there.
 * `starting` are tasks this pass is deciding on: a held one among them isn't counted as waiting, or its own start would
 * need a second slot.
 */
export function machineTaken(
  services: Services,
  machineId: string,
  now: Date,
  starting: ReadonlySet<string> = new Set(),
): { taken: number; wanting: boolean; pending: number } {
  const { sail, tasks, holds } = services;
  const planned = tasks.summaries({ status: "planned" });
  // One that won't start there (its attempt spent, the automation off or paused for it) would take the room for ever.
  const held = planned.filter((task) => holds.get(task.id)?.machineId === machineId && wouldStart(services, task));
  const waiting = held.filter((task) => !starting.has(task.id));
  // Cortex's own start of a task set to run on the machine is one too, until the hand-over that comes with it. Once the
  // machine holds the task, the start counts as its active run (`sail.usage`, ADR 0042), in Planned or out of it.
  const onTheWay = planned.filter(
    (task) =>
      !holds.get(task.id) &&
      taskRunsOn(services, task.id).machineId === machineId &&
      sail
        .runsForTask(task.id, 20)
        .some(
          (r) =>
            r.automation === SAIL_START_PLANNED && !r.machine && !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status),
        ),
  );
  const { active } = sail.usage(agentKeys(services), new Date(0).toISOString(), machineId);
  const taken = active + machineWorkingAgents(services, machineId, now) + waiting.length + onTheWay.length;
  // Only a task Start planned would start takes a turn: one that is blocked, say, would hold the other boards back.
  const wanting =
    held.length > 0 ||
    planned.some(
      (task) =>
        !holds.get(task.id) && taskRunsOn(services, task.id).machineId === machineId && wouldStart(services, task),
    );
  return { taken, wanting, pending: waiting.length + onTheWay.length };
}

/**
 * How many more tasks a machine can start now, as far as the board knows: its limit, less what the board has taken of
 * it (machineTaken). On a machine that works for several boards, also the machine's limit for all of them, less what
 * the others have taken, with boards taking turns (roomOnMachine). Quiet hours and the daily caps are left to the
 * machine, which goes by its own clock: it then keeps at most this many waiting there.
 */
export function machineRoom(services: Services, machineId: string, now: Date): number {
  return machineRoomOf(services, machineId, now).room;
}

/**
 * machineRoom, with how many of the tasks it counts the machine holds or is being handed without having started them
 * (`pending`): what the machine's own count of its free slots doesn't know of yet (picking.ts).
 */
export function machineRoomOf(
  services: Services,
  machineId: string,
  now: Date,
  starting?: ReadonlySet<string>,
): { room: number; pending: number } {
  const { taken, pending } = machineTaken(services, machineId, now, starting);
  const own = services.sail.machineLimits(machineId).here.maxConcurrent - taken;
  const room = Math.max(0, Math.min(own, roomOnMachine(services.sail.machineShareOn(machineId, now), taken)));
  return { room, pending };
}

/**
 * The first of `candidates` each machine has room for, in their order. A task on Any machine takes the room of the
 * machine the board would pick for it with what is left (`picksFor`); the start picks again with the latest word.
 */
function withinRoom(
  services: Services,
  candidates: Candidate[],
  now: Date,
  picksFor?: (taskId: string, roomOf: (machineId: string) => number) => string | null,
): Candidate[] {
  const room = new Map<string, number>();
  // Each candidate takes one slot below, so the room leaves out the held ones it already counts as waiting.
  const starting = new Set(candidates.map((c) => c.taskId!));
  const roomOf = (machineId: string) => room.get(machineId) ?? machineRoomOf(services, machineId, now, starting).room;
  return candidates.filter((c) => {
    const where = taskRunsOn(services, c.taskId!);
    const machineId = where.machineId ?? (where.any && picksFor ? picksFor(c.taskId!, roomOf) : null);
    if (!machineId) return false;
    const left = roomOf(machineId);
    room.set(machineId, left - 1);
    return left > 0;
  });
}

/** What the runner recorded, without the agent's answer. */
const patchOf = ({ result: _result, output: _output, ...patch }: RunnerResult) => patch;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Waits for the task to leave Planned, up to `deadline` (ms since the epoch): "left", "late", or "failed" once the live
 * poll, after `since`, sees the run's T3 thread failed (it will never move the task, so the grace period isn't waited
 * out).
 */
async function leftPlanned(
  services: Services,
  taskId: string,
  deadline: number,
  thread: { url: string; since: number } | null,
): Promise<"left" | "late" | "failed"> {
  for (;;) {
    const task = services.tasks.summary(taskId);
    if (task.status !== "planned") return "left";
    const link = thread && task.links.find((l) => l.kind === "t3_thread" && l.url === thread.url);
    if (
      link?.kind === "t3_thread" &&
      link.snapshot?.status === "failed" &&
      link.syncedAt !== null &&
      Date.parse(link.syncedAt) > thread!.since
    ) {
      return "failed";
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "late";
    await sleep(Math.min(START_POLL_MS, remaining));
  }
}

const failed = (reason: string, patch: Partial<ActionResult> = {}): ActionResult => ({
  ...patch,
  status: "failed",
  error: `Sail couldn't start this task: ${reason}`,
  needsAttention: true,
});

/**
 * Starts an agent on Planned tasks, one per entry into Planned. Eligible: in Planned, the task's Sail flag On
 * (Default never starts), a plan, nothing unfinished blocking it. The engine adds the concurrency cap, quiet hours
 * and the daily caps. Tasks go in board order, and the engine takes as many as there is room for.
 *
 * The agent moves the task to In Progress itself. A T3 Code that can't be reached is waited for (the runner holds the
 * run for up to ten minutes). A run that fails, or leaves the task in Planned past the grace
 * period, is flagged on the task and notified; it is never retried, because the dedupe key holds the task's
 * `statusChangedAt`: moving it out and back into Planned is the way to try again.
 */
export const startPlanned = defineAutomation({
  key: SAIL_START_PLANNED,
  title: "Start planned tasks",
  description: "Starts an agent on each Planned task whose Sail flag is On, once it has a plan and nothing blocks it.",
  needsAgent: true,
  needsRepo: true,
  // A job that ended while the board restarted is judged as `act` judges a headless run: by whether its agent moved
  // the task out of Planned, as the machine's log (read up to the job's end) says.
  afterRestart: (started, { services, run }) => {
    const task = services.tasks.summary(run.taskId!);
    const patch = patchOf(started);
    if (task.status === "planned") return failed(`the agent didn't move ${taskLabel(task)} out of Planned`, patch);
    return { ...patch, summary: `Started ${taskLabel(task)} headless` };
  },
  group: "ship",
  schema: ConfigSchema,
  fields: FIELDS,
  defaults: DEFAULTS,
  check: ({ services, projects, engine, now, handsOver, handsOverByRoom, picksFor, ownsTask }) => {
    const self = services.sail.automations().find((a) => a.key === SAIL_START_PLANNED);
    // Priority tasks first, whatever their project; then project order, then board position.
    const candidates = projects
      .flatMap(({ project }, projectIndex) =>
        // A lane with no folder (General) has nothing to check out, and no T3 project to start a thread in. Cortex's
        // projects have no folder, only a repository or a machine's folder (onMachine), and start on a machine.
        !project.workspaceRoot &&
        !project.t3ProjectId &&
        !(handsOverByRoom && (project.repository || project.onMachine))
          ? []
          : services.tasks
              .summaries({ projectId: project.id, status: "planned" })
              .filter((task) => notStartable(task) === null)
              .filter((task) => project.workspaceRoot || project.t3ProjectId || handsOver?.(task.id))
              .map((task) => ({ task, projectIndex })),
      )
      .sort(
        (a, b) =>
          Number(b.task.priority) - Number(a.task.priority) ||
          a.projectIndex - b.projectIndex ||
          (a.task.position < b.task.position ? -1 : a.task.position > b.task.position ? 1 : 0),
      )
      .flatMap(({ task }) => {
        // As the engine resolves the task (its epic, project or the board). Off there, the engine drops it, so it must
        // take no room; in Preview the engine only records it, so it takes none either.
        const resolved = self && services.sail.resolve(self, task.projectId, task.parent?.id ?? null);
        if (resolved && !resolved.enabled) return [];
        return [
          {
            candidate: {
              dedupeKey: startKey(task),
              summary: `start ${taskLabel(task)} "${task.title}"`,
              taskId: task.id,
              // Only handed to a machine that starts it itself: no agent here, so the board's quiet hours and caps
              // don't hold it back, and the machine's own apply there (on Cortex, which starts it there itself, the
              // engine applies them: placement.countsOn).
              ...(handsOver?.(task.id) ? { startsNoAgent: true } : {}),
            } satisfies Candidate,
            preview: engine.dryRun || (resolved?.preview ?? false),
          },
        ];
      });
    const previewed = candidates.filter((c) => c.preview).map((c) => c.candidate);
    // A dry run only previews, whatever is working.
    if (engine.dryRun) return previewed;
    // Tasks that already had their attempt (failed, or still starting) are the engine's to skip: they mustn't use up
    // the room the tasks below them need.
    const fresh = candidates
      .filter((c) => !c.preview)
      .map((c) => c.candidate)
      .filter((c) => !services.sail.hasRun(SAIL_START_PLANNED, c.dedupeKey, false))
      .filter((c) => !startUnderWay(services, services.tasks.summary(c.taskId), now.getTime()))
      // A task a machine's own Sail starts takes none of this server's room, even before its run is back here.
      .filter((c) => ownsTask?.(c.taskId) !== false);
    // Hand-overs take none of the room below.
    const handedOver = fresh.filter((c) => c.startsNoAgent);
    const handOvers = handsOverByRoom ? withinRoom(services, handedOver, now, picksFor) : handedOver;
    const starts = fresh.filter((c) => !c.startsNoAgent);
    if (starts.length === 0) return [...handOvers, ...previewed];
    // The engine's cap counts runs, which for T3 end once the thread starts: leave room for the threads still working.
    const running = services.sail.usage(agentKeys(services), new Date(0).toISOString()).active;
    const atWork = running + workingAgents(services, now);
    const room = Math.min(
      engine.maxConcurrent - atWork - services.sail.agentsElsewhere(),
      roomOnMachine(services.sail.machineShare(now), atWork),
    );
    return [...handOvers, ...starts.slice(0, Math.max(0, room)), ...previewed];
  },
  act: async (candidate, { services, runner, run, config, boardUrl }) => {
    const task = services.tasks.summary(candidate.taskId!);
    const reason = notStartable(task);
    if (reason) return { status: "skipped", summary: `Skipped ${taskLabel(task)}: ${reason}` };
    // Its key given back: this entry is tried again once that agent is done.
    if (startUnderWay(services, task, Date.now(), run.id)) {
      return {
        status: "skipped",
        release: true,
        summary: `Skipped ${taskLabel(task)}: its last start is still at work`,
      };
    }

    const prompt = [
      taskHandoffPrompt({ task, boardUrl, mode: "work", linkedThread: true }),
      unattendedNote(
        config.skill,
        heldSkillText(
          services,
          config.skill,
          services.holds.get(task.id)?.machineId ?? taskRunsOn(services, task.id).machineId,
        ),
      ),
    ].join("\n");
    const working = activeWorkingBranch(task);
    let started: RunnerResult;
    // The wait gave up because an older start's agent went back to work: this entry is tried once it is done.
    let olderAtWork = false;
    try {
      started = await runner.start({
        run,
        label: "Start planned",
        prompt,
        // A wait for T3 can take minutes: the task may have been started by hand, moved or archived meanwhile.
        stillWanted: () => {
          try {
            const now = services.tasks.summary(task.id);
            olderAtWork = notStartable(now) === null && startUnderWay(services, now, Date.now(), run.id);
            if (notStartable(now) !== null) return false;
            return !olderAtWork;
          } catch {
            // Deleted meanwhile.
            return false;
          }
        },
        operation: "taskRun",
        shape: "taskRun",
        options: config,
        // A task reassigned before it left Planned may have work already (fleet.md#handover-branches). An integration
        // epic's task starts from its branch whatever the setting says: its PR goes there.
        ...(working
          ? { workspace: { branch: working } }
          : task.integrationBranch
            ? { workspace: { prBase: task.integrationBranch } }
            : config.baseRef.trim()
              ? { workspace: { baseRef: config.baseRef.trim() } }
              : {}),
      });
    } catch (error) {
      if (error instanceof RunAbandonedError) {
        return {
          status: "skipped",
          ...(olderAtWork ? { release: true } : {}),
          summary: `Skipped ${taskLabel(task)}: ${error.message}`,
        };
      }
      // The machine went away as it was handed over. The task goes on waiting for it, and the key is given up so the
      // pass after it is back starts it.
      if (error instanceof MachineWaitError) {
        return { status: "skipped", release: true, summary: `${taskLabel(task)} waits: ${error.message}` };
      }
      // A headless run only ends when the agent does: one that hit its budget or timeout did start.
      const begun = services.tasks.summary(task.id).status !== "planned";
      return begun
        ? {
            status: "failed",
            error: `Sail's agent stopped before finishing: ${messageOf(error)}`,
            needsAttention: true,
          }
        : failed(messageOf(error));
    }

    // A T3 thread or a terminal is only up, and has the grace period to move the task; a headless agent is over, so it
    // either moved the task or never will. The grace period starts once the thread is up: the runner may have waited for T3.
    const deadline = Date.now() + config.graceMinutes * 60_000;
    const patch = patchOf(started);
    const thread = started.runner === "t3" && started.threadUrl ? { url: started.threadUrl, since: Date.now() } : null;
    const outcome = await leftPlanned(services, task.id, started.runner === "headless" ? Date.now() : deadline, thread);
    if (outcome === "failed") {
      return failed(`its T3 Code thread failed before moving ${taskLabel(task)} out of Planned`, patch);
    }
    if (outcome === "late") {
      return failed(
        `the agent didn't move ${taskLabel(task)} out of Planned within ${config.graceMinutes} minutes`,
        patch,
      );
    }
    return {
      ...patch,
      summary: `Started ${taskLabel(task)} ${ranWhere(started.runner)}`,
    };
  },
});
