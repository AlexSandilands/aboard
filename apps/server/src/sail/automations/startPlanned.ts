import {
  taskLabel,
  SAIL_ACTIVE_STATUSES,
  SAIL_START_PLANNED,
  ReviewSkillRef,
  activeWorkingBranch,
  ranWhere,
  taskHandoffPrompt,
  type SailField,
  type TaskSummary,
} from "@repo/contracts";
import { z } from "zod";
import { messageOf } from "../../integrations/util.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import type { Services } from "../../services/types.ts";
import { RUNNER_DEFAULTS, RUNNER_OPTION_SHAPE, runnerFields } from "../runnerOptions.ts";
import { roomOnMachine } from "../limits.ts";
import { agentKeys, machineRoomOf, notStartable, startKey, workingAgents } from "../capacity.ts";
import { liveAgent } from "../liveAgent.ts";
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

/** Why a start of a task mustn't launch, and whether that is an agent of the task's that may still be at work. */
export interface StartRefusal {
  why: string;
  /** Start planned gives the entry back for this one only: it is tried again once that agent is done. */
  liveAgent: boolean;
}

/**
 * Asked by the machine right before it launches a start Cortex sent it, after every wait there (T3 Code coming up, the
 * repository's gate): why it mustn't, or null. The same rule as the check and the action here (`liveAgent`), on the
 * task as it is now, so an agent that went back to work while the start waited stops it; and Start planned still on
 * where the run was recorded (not paused, in Preview or switched off since), as the engine's own check asks.
 */
export function startRefusalOf(services: Services, runId: string): StartRefusal | null {
  const no = (why: string): StartRefusal => ({ why, liveAgent: false });
  let run;
  try {
    run = services.sail.run(runId);
  } catch {
    return no("Sail's start of it is gone");
  }
  if (run.automation !== SAIL_START_PLANNED || !run.taskId) return null;
  if (!SAIL_ACTIVE_STATUSES.includes(run.status)) return no("Sail's start of it has ended");
  let task;
  try {
    task = services.tasks.summary(run.taskId);
  } catch {
    return no("its task is gone");
  }
  const off = switchedOff(services, task);
  if (off) return no(off);
  const reason = notStartable(task);
  if (reason) return no(reason);
  const live = liveAgent(services, task.id, run.id);
  return live ? { why: live, liveAgent: true } : null;
}

/** The same, as the reason alone. */
export function startRefusal(services: Services, runId: string): string | null {
  return startRefusalOf(services, runId)?.why ?? null;
}

/** Why Start planned may not start the task now by its switches: Sail paused, in Preview, or the automation off for it. */
function switchedOff(services: Services, task: TaskSummary): string | null {
  const sail = services.sail;
  if (sail.status().paused) return "Sail is paused";
  if (sail.engine().dryRun) return "Sail is in Preview";
  if (sail.isAutoPaused(SAIL_START_PLANNED, task.projectId)) return "Start planned is paused in its project";
  const automation = sail.automations().find((a) => a.key === SAIL_START_PLANNED);
  if (!automation) return "Start planned is gone";
  const resolved = sail.resolve(automation, task.projectId, task.parent?.id ?? null);
  if (!resolved.enabled) return "Start planned is off for it";
  if (resolved.preview) return "Start planned is in Preview for it";
  return null;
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
      .filter((c) => liveAgent(services, c.taskId) === null)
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
    if (reason)
      return {
        status: "skipped",
        summary: `Skipped ${taskLabel(task)}: ${reason}`,
      };
    // Its key given back: this entry is tried again once that agent is done.
    const live = liveAgent(services, task.id, run.id);
    if (live)
      return {
        status: "skipped",
        release: true,
        summary: `Skipped ${taskLabel(task)}: ${live}`,
      };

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
    /** Why the start was last found unwanted here: an abandonment from that check gives its entry back by it. */
    const lastRefusal: { at: StartRefusal | null } = { at: null };
    let started: RunnerResult;
    try {
      started = await runner.start({
        run,
        label: "Start planned",
        prompt,
        // A wait for T3 can take minutes: the task may have been started by hand, moved or archived meanwhile, or an
        // agent linked to it gone back to work. A machine asks the same right before its launch (`startRefusal`).
        stillWanted: () => {
          const refused = startRefusalOf(services, run.id);
          if (refused) lastRefusal.at = refused;
          return refused === null;
        },
        // The same as the last word before the agent's process or T3 Code's launch call, after every wait and the
        // launch's own setup, on a board that starts its own. A machine asks Cortex there instead (`startCheck`).
        beforeLaunch: async () => {
          const refused = startRefusalOf(services, run.id);
          if (refused)
            throw new RunAbandonedError(refused.why, {
              liveAgent: refused.liveAgent,
            });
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
        // Given back when it was an agent of the task's at work that stopped it, as the refusal said when it was made
        // (the machine's, or this side's last check): this entry is tried once that agent is done. Any other reason
        // (a stop, a move, a switch) ends the entry, whatever the task's links say by the time it is heard of here.
        // A check here that said no ends the start at once, so the last refusal is the one that ended it.
        const refused = lastRefusal.at;
        const forAgent = error.liveAgent || refused?.liveAgent === true;
        return {
          status: "skipped",
          ...(forAgent ? { release: true } : {}),
          summary: `Skipped ${taskLabel(task)}: ${error.message}`,
        };
      }
      // The machine went away as it was handed over. The task goes on waiting for it, and the key is given up so the
      // pass after it is back starts it.
      if (error instanceof MachineWaitError) {
        return {
          status: "skipped",
          release: true,
          summary: `${taskLabel(task)} waits: ${error.message}`,
        };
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
