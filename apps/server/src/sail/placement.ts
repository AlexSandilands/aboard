import {
  SAIL_FIX_PRS,
  SAIL_IMPROVE,
  SAIL_MERGE_EPIC_PRS,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  customAutomationId,
  type CustomAutomation,
  type MachinePick,
  type RunMachine,
} from "@repo/contracts";
import { taskRunsOn } from "../services/machines/runOn.ts";
import type { Services } from "../services/types.ts";
import { improveMachineOf } from "./automations/improveAutomations.ts";
import type { Automation, Candidate } from "./types.ts";

// Which server's Sail acts on what (docs/features/fleet.md#sail-on-the-machine). Cortex decides every run, of a task
// (ADR 0042) or of work without one (ADR 0044), and sends each that needs a machine to one; what only acts on the board
// (Recurring tasks) it runs itself. A runner runs no Sail engine at all. Work a machine took on before ADR 0044
// (`sail_work`) waits until it is released: the machine on Cortex's current config at the end of a full log read, and no
// run of that work still going there (sailSync.ts, workPlaces.release). Each candidate has exactly one server that acts
// on it, so nothing runs twice.

/** The built-in automations whose runs work on a task's code, which Cortex sends to the task's machine. */
export const RUNNER_AUTOMATIONS: ReadonlySet<string> = new Set([
  SAIL_START_PLANNED,
  SAIL_REVIEW_PRS,
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_TASK_SESSIONS,
]);

/** Decides, for one server's engine, which automations it runs and which of their candidates are its own. */
export interface Placement {
  runsHere(automation: Automation): boolean;
  owns(candidate: Candidate, automation: Automation): boolean;
  /**
   * Whether the automation looks at the project here at all. Asked before its check, which may start a script there:
   * `owns` is only asked of what a check found. Everywhere when unset.
   */
  looksAt?(automation: Automation, projectId: string): boolean;
  /** Whether other people's PRs in the project, which belong to no task, are this server's to review. True when unset. */
  reviewsOthersIn?(projectId: string): boolean;
  /**
   * In the cloud: the machine this run is sent to, for work no machine holds a task for (ADR 0032). Settled when the run
   * is recorded, so a change of machine meanwhile never has it run twice. Null runs where everything else does.
   */
  sendsTo?(candidate: Candidate, automation: Automation): RunMachine | null;
  /**
   * In the cloud: the machine an agent run of a task's work goes to with its task (ADR 0042), the one holding it or the
   * one it is set to run on, whose limit holds it and which its run counts toward. A start counts,
   * though it says it starts no agent here: it carries its agent there. Null when there is no machine yet (one picked on
   * Any machine is noted as the run is sent, `sail.ranOn`) or the run starts no agent.
   */
  countsOn?(candidate: Candidate, automation: Automation): string | null;
  /**
   * Whether starting this task hands it to the machine it is set to run on first, the run then going there with it
   * (fleet.md#choosing-the-machine). Such a start runs no agent here. Cortex's only.
   */
  handsOver?(taskId: string): boolean;
  /**
   * Hand a machine only as many tasks as it has room to start, so the rest can still be changed on the board and set to
   * another machine. Cortex's.
   */
  handsOverByRoom?: boolean;
  /**
   * On Any machine (ADR 0039): the machine Cortex would pick for the task now, `roomOf` saying how many more tasks
   * each can still be given this pass; null when none can take it. A cloud server's.
   */
  picksFor?(taskId: string, roomOf: (machineId: string) => number): string | null;
}

/**
 * Whether an automation only changes the board or asks a git host, so a cloud server can run it with no runner. A custom
 * automation never does: each starts an agent, a command or a script.
 */
export const runsWithoutComputer = (automation: Pick<Automation, "key" | "needsAgent">): boolean =>
  !automation.needsAgent && customAutomationId(automation.key) === null;

/**
 * The automations Cortex has switches for though it starts no agent itself: it sends each run to a machine, a task's
 * to the task's, Orchestrate's look over a project to the one the project runs on, and Dream's review of
 * a machine's own runs to that machine.
 */
const CLOUD_MACHINE_AUTOMATIONS: ReadonlySet<string> = new Set([
  SAIL_START_PLANNED,
  SAIL_REVIEW_PRS,
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_ORCHESTRATE,
  SAIL_TASK_SESSIONS,
  SAIL_IMPROVE,
]);

/** These start a task's agent through the hand-over (`handOverFirst`, fleet/cortex/startOn.ts), not as a run sent here. */
const HANDS_OVER: ReadonlySet<string> = new Set([SAIL_START_PLANNED, SAIL_TASK_SESSIONS]);

/** Whether an automation can be switched on at Cortex: it runs there, or Cortex sends its runs to machines. */
export const runsFromCloud = (automation: Pick<Automation, "key" | "needsAgent">): boolean =>
  runsWithoutComputer(automation) ||
  CLOUD_MACHINE_AUTOMATIONS.has(automation.key) ||
  customAutomationId(automation.key) !== null;

const customOf = (s: Services, key: string): CustomAutomation | null => {
  const id = customAutomationId(key);
  if (!id) return null;
  try {
    return s.customAutomations.get(id);
  } catch {
    return null;
  }
};

/** Where a run goes now, or why none can take it (fleet/cortex/workWait.ts). */
type WorkMachine = { machine: RunMachine; wait: null } | { machine: null; wait: unknown };

/**
 * Cortex's (fleet.md#choosing-a-machine-on-cortex), which starts no agent itself. Start planned
 * and Task sessions start a task on its machine, and only one whose machine can take it now (`canTake`). One with no
 * machine, or whose machine is away, isn't a candidate yet, so it spends no attempt: the pass after its machine is back
 * starts it.
 *
 * Work without a task is decided here and sent to a machine for each run (ADR 0044): Orchestrate's look over a project,
 * custom automations (on a schedule, their check script, or set off by a task none holds) and other people's PRs.
 * Unrecorded while no machine can take it, so waiting fails nothing.
 */
export function cloudPlacement(
  canTake: (taskId: string) => boolean,
  deps: {
    services: () => Services;
    /** Whether a task is on its way to a machine: a start meanwhile would hand it over twice. */
    handingOver?: (taskId: string) => boolean;
    /** Where a run of an automation's work in a project goes now: named, or picked on Any machine. */
    workMachine: (work: { automation: string; projectId: string }, needsAgent: boolean) => WorkMachine;
    /** Where a run of an automation set off by a task no machine holds goes now. */
    taskWorkMachine: (taskId: string, needsAgent: boolean, automation: string) => WorkMachine;
    /** Whether a run of work in a project can go to this machine now: Dream's run for its own runs. */
    onMachine?: (machineId: string, projectId: string, needsAgent: boolean) => WorkMachine;
    /** The machine for a task on Any machine now (fleet/cortex/picking.ts). */
    pick?: (taskId: string, roomOf?: (machineId: string) => number) => MachinePick;
    /** Whether the computer Cortex itself is on starts nothing new now, as Cortex waits to stop. False when unset. */
    selfHeld?: () => boolean;
  },
): Placement {
  /** On Any machine with no machine picked yet: the start picks one, and hands the task to it. */
  const toPick = (taskId: string): boolean => {
    const s = deps.services();
    if (!deps.pick || s.holds.get(taskId)) return false;
    const where = taskRunsOn(s, taskId);
    return where.any && where.machineId === null;
  };
  /**
   * The machine a run is sent to: undefined for what isn't sent here (it only changes the board, starts through the
   * hand-over, or follows a held task through remoteWork), null when no machine can take it now.
   */
  const resolve = (candidate: Candidate, automation: Automation): RunMachine | null | undefined => {
    const s = deps.services();
    const custom = customOf(s, automation.key) !== null;
    // Recorded only, a failed check say: nothing runs for it anywhere.
    if (candidate.startsNoAgent) return undefined;
    // Each machine reviews its own runs: the run waits for that machine, and goes nowhere else.
    if (automation.key === SAIL_IMPROVE) {
      const machineId = improveMachineOf(candidate);
      if (!machineId || !candidate.projectId || !deps.onMachine) return null;
      return deps.onMachine(machineId, candidate.projectId, automation.needsAgent).machine;
    }
    if (candidate.taskId) {
      // A start gives the task to its machine first (handOverFirst), and what starts no agent only changes the board.
      if (!custom && (HANDS_OVER.has(automation.key) || !automation.needsAgent)) return undefined;
      // On a machine, the run follows the task there, carrying it (ADR 0042).
      if (s.holds.get(candidate.taskId)) return undefined;
      return deps.taskWorkMachine(candidate.taskId, automation.needsAgent, automation.key).machine;
    }
    if (!custom && automation.key !== SAIL_ORCHESTRATE && automation.key !== SAIL_REVIEW_PRS) return undefined;
    if (!candidate.projectId) return null;
    return deps.workMachine({ automation: automation.key, projectId: candidate.projectId }, automation.needsAgent)
      .machine;
  };
  /**
   * Whether the run would start something in Cortex, or on a machine that holds its task, which starts nothing new now as its
   * server waits to stop (ADRs 0057, 0058). Every other run's machine is asked where it is chosen (`waitFor`).
   */
  const waitsForUpdate = (candidate: Candidate, automation: Automation): boolean => {
    // Made by Cortex itself, a merge say, for a task of any machine: the stop would cut it off, or wait for one after another.
    // A start says `startsNoAgent` too, but its agent runs on the task's machine: other machines go on, and a start for this
    // one waits below, or in `canTake`.
    const madeHere = !HANDS_OVER.has(automation.key) && (candidate.startsNoAgent || runsWithoutComputer(automation));
    if (madeHere && deps.selfHeld?.()) return true;
    const s = deps.services();
    const starts =
      HANDS_OVER.has(automation.key) ||
      (!candidate.startsNoAgent && (automation.needsAgent || customOf(s, automation.key) !== null));
    const holder = starts && candidate.taskId ? s.holds.get(candidate.taskId) : null;
    return holder !== null && s.fleet.heldForUpdate(holder.machineId);
  };
  // owns and sendsTo are asked one after the other of the same candidate, with nothing in between: the pick is made
  // once, so the run goes where owns found room.
  const resolved = new WeakMap<Candidate, RunMachine | null | undefined>();
  const destination = (candidate: Candidate, automation: Automation): RunMachine | null | undefined => {
    if (resolved.has(candidate)) return resolved.get(candidate);
    const to = resolve(candidate, automation);
    resolved.set(candidate, to);
    return to;
  };
  return {
    handsOverByRoom: true,
    // A start of a task on a machine, or set to run on one, goes there with the run (ADR 0042), under that machine's room.
    handsOver: (taskId) => {
      const s = deps.services();
      return s.holds.get(taskId) !== null || taskRunsOn(s, taskId).machineId !== null || toPick(taskId);
    },
    ...(deps.pick ? { picksFor: (taskId, roomOf) => deps.pick!(taskId, roomOf).machineId } : {}),
    runsHere(automation) {
      // Every custom automation, schedules included: the server decides each run and sends it (ADR 0044).
      if (customOf(deps.services(), automation.key)) return true;
      // A task's automations too, the server sending each run to the task's machine (ADR 0042).
      return (
        runsWithoutComputer(automation) ||
        RUNNER_AUTOMATIONS.has(automation.key) ||
        automation.key === SAIL_ORCHESTRATE ||
        automation.key === SAIL_IMPROVE
      );
    },
    // Every project: the server runs a schedule's slots and its check script itself.
    looksAt: () => true,
    owns(candidate, automation) {
      if (candidate.taskId && deps.handingOver?.(candidate.taskId)) return false;
      if (waitsForUpdate(candidate, automation)) return false;
      if (HANDS_OVER.has(automation.key)) {
        if (candidate.taskId == null) return false;
        // Started from here though on a machine already: the run goes to it, carrying the task (ADR 0042).
        return deps.services().holds.get(candidate.taskId) !== null || canTake(candidate.taskId);
      }
      const to = destination(candidate, automation);
      // Unrecorded while no machine can take it: it isn't a failed run, and goes once one can.
      return to !== null;
    },
    sendsTo: (candidate, automation) => destination(candidate, automation) ?? null,
    countsOn: (candidate, automation) => {
      if (!candidate.taskId || !automation.needsAgent) return null;
      if (candidate.startsNoAgent && !HANDS_OVER.has(automation.key)) return null;
      const s = deps.services();
      return s.holds.get(candidate.taskId)?.machineId ?? taskRunsOn(s, candidate.taskId).machineId;
    },
  };
}

/**
 * A runner's: nothing. Cortex decides every run, with a task or without (ADRs 0042, 0044), and sends each here as a
 * job; the runner's engine isn't even started (integrations/index.ts), and this keeps a pass asked of it empty.
 */
export const runnerPlacement = (): Placement => ({
  runsHere: () => false,
  looksAt: () => false,
  reviewsOthersIn: () => false,
  owns: () => false,
});
