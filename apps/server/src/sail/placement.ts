import {
  SAIL_FIX_PRS,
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
import type { BridgeChannel } from "../integrations/fleet/bridgeChannel.ts";
import { taskRunsOn } from "../services/runOn.ts";
import type { Services } from "../services/types.ts";
import { STANDBY_AWAY_SLOTS } from "./automations/orchestrate.ts";
import type { Automation, Candidate, Standby } from "./types.ts";

// Which server's Sail acts on what (docs/features/fleet.md#sail-on-the-machine). A machine that
// runs Sail itself does so for the tasks it holds and the scheduled automations pinned to it; the board does
// everything else. Each candidate has exactly one server that acts on it, so nothing runs twice. The one exception is
// Orchestrate, which a runner also runs over the tasks it holds while its board is away (its standby), and stands down
// when the board is back.

/**
 * The built-in automations a runner runs over the tasks it holds: the ones that carry a task from Planned to merged,
 * and Task sessions for the sessions the board's Orchestrate asked for on them (passed on as held edits). The rest are
 * about the board (its lanes, digests, recurring tasks, Orchestrate's look over a project) and stay there. So do other
 * people's PRs on a board at home; a cloud server gives each project's to its machine (`reviewsOthersIn`).
 */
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
   * one it is set to run on, whose limits, quiet hours and caps hold it and which its run counts toward. A start counts,
   * though it says it starts no agent here: it carries its agent there. Null when there is no machine yet (one picked on
   * Any machine is noted as the run is sent, `sail.ranOn`) or the run starts no agent.
   */
  countsOn?(candidate: Candidate, automation: Automation): string | null;
  /** On a runner while its board is away, for Orchestrate: it runs as the board's stand-in. Null otherwise. */
  standby?(automation: Automation): Standby | null;
  /**
   * Whether starting this task here only hands it to the machine it is set to run on, whose own Sail then
   * starts it (fleet.md#handing-over-at-start). Such a start runs no agent here. A board's only.
   */
  handsOver?(taskId: string): boolean;
  /**
   * Hand a machine only as many tasks as it has room to start, so the rest can still be changed on the board and set to
   * another machine. A cloud server's: a board at home may be off when the machine has room, so it hands over all.
   */
  handsOverByRoom?: boolean;
  /**
   * On Any machine (ADR 0039): the machine the board would pick for the task now, `roomOf` saying how many more tasks
   * each can still be given this pass; null when none can take it. A cloud server's.
   */
  picksFor?(taskId: string, roomOf: (machineId: string) => number): string | null;
}

/** Orchestrate's shortest interval: the board is away for the standby no sooner than this many of them. */
const MIN_EVERY_MINUTES = 5;

/**
 * Whether an automation only changes the board or asks a git host, so a cloud server can run it with no runner. A custom
 * automation never does: each starts an agent, a command or a script.
 */
export const runsWithoutComputer = (automation: Pick<Automation, "key" | "needsAgent">): boolean =>
  !automation.needsAgent && customAutomationId(automation.key) === null;

/**
 * The automations a cloud server has switches for though it starts no agent: a machine runs them over the tasks it
 * holds, and Orchestrate's look over a project, which the server decides on, on the one the project runs on.
 */
const CLOUD_MACHINE_AUTOMATIONS: ReadonlySet<string> = new Set([
  SAIL_START_PLANNED,
  SAIL_REVIEW_PRS,
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_ORCHESTRATE,
  SAIL_TASK_SESSIONS,
]);

/** What a cloud server does of these is give the task to its machine, whose own Sail then starts the agent. */
const HANDS_OVER: ReadonlySet<string> = new Set([SAIL_START_PLANNED, SAIL_TASK_SESSIONS]);

/** Whether an automation can be switched on at a cloud server: it runs there, or on the machines it hands tasks to. */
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

/**
 * A board's: everything, except the tasks held by a machine that runs Sail itself and the scheduled automations
 * pinned to a machine. `runsSail` says whether a machine does: false for a runner from before it (the board then
 * sends that machine its runs, as it did), null while unknown, which counts as yes.
 * A task on its way to a machine (`handingOver`) is left alone too: a start here meanwhile would hand it over twice. So
 * is one taken back by force from a machine that hasn't let go of it yet (`holds.lettingGo`, ADR 0034).
 */
export function boardPlacement(
  services: () => Services,
  runsSail: (machineId: string) => boolean | null,
  handingOver: (taskId: string) => boolean = () => false,
): Placement {
  /**
   * Pinned to a machine that runs it. One the board no longer has, or that doesn't run Sail (a runner from before it),
   * leaves it here, rather than nowhere.
   */
  const pinnedAway = (custom: CustomAutomation | null): boolean => {
    const pinned = custom?.machineId;
    return (
      !!pinned &&
      services()
        .fleet.list()
        .some((m) => m.id === pinned) &&
      runsSail(pinned) !== false
    );
  };
  return {
    runsHere: () => true,
    owns(candidate, automation) {
      const s = services();
      if (candidate.taskId) {
        if (handingOver(candidate.taskId)) return false;
        // Taken back by force from a machine that hasn't let go yet: its agent or Sail may still be at work on it.
        if (s.holds.lettingGo(candidate.taskId).length > 0) return false;
        const hold = s.holds.get(candidate.taskId);
        return !hold || runsSail(hold.machineId) === false;
      }
      return !pinnedAway(customOf(s, automation.key));
    },
    looksAt(automation) {
      const custom = customOf(services(), automation.key);
      return custom?.trigger.kind !== "schedule" || !pinnedAway(custom);
    },
    handsOver(taskId) {
      const s = services();
      if (s.holds.get(taskId)) return false;
      const { machineId } = taskRunsOn(s, taskId);
      return machineId !== null && runsSail(machineId) !== false;
    },
  };
}

/** Where a run goes now, or why none can take it (integrations/fleet/workWait.ts). */
type WorkMachine = { machine: RunMachine; wait: null } | { machine: null; wait: unknown };

/**
 * A cloud server's (fleet.md#choosing-a-machine-on-cortex): a board's, less what starts an agent on it. Start planned
 * and Task sessions only hand tasks over, and only ones whose machine can take them now (`canTake`). One with no
 * machine, or whose machine is away, isn't a candidate yet, so it spends no attempt: the pass after its machine is back
 * starts it.
 *
 * Work without a task is decided here and sent to a machine for each run (ADR 0044): Orchestrate's look over a project,
 * custom automations (on a schedule, their check script, or set off by a task none holds) and other people's PRs.
 * Unrecorded while no machine can take it, so waiting fails nothing.
 */
export function cloudPlacement(
  onBoard: Placement,
  canTake: (taskId: string) => boolean,
  deps: {
    services: () => Services;
    /** Where a run of an automation's work in a project goes now: named, or picked on Any machine. */
    workMachine: (work: { automation: string; projectId: string }, needsAgent: boolean) => WorkMachine;
    /** Where a run of an automation set off by a task no machine holds goes now. */
    taskWorkMachine: (taskId: string, needsAgent: boolean) => WorkMachine;
    /** The machine for a task on Any machine now (integrations/fleet/picking.ts). */
    pick?: (taskId: string, roomOf?: (machineId: string) => number) => MachinePick;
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
   * The machine a run is sent to: undefined for what isn't sent (it only changes the board, or a machine's own Sail
   * looks after it), null when no machine can take it now.
   */
  const resolve = (candidate: Candidate, automation: Automation): RunMachine | null | undefined => {
    const s = deps.services();
    const custom = customOf(s, automation.key) !== null;
    // Recorded only, a failed check say, or a variable missing: nothing runs for it anywhere.
    if (candidate.startsNoAgent) return undefined;
    if (candidate.taskId) {
      // A start gives the task to its machine first (handOverFirst), and what starts no agent only changes the board.
      if (!custom && (HANDS_OVER.has(automation.key) || !automation.needsAgent)) return undefined;
      // On a machine, the run follows the task there, carrying it (ADR 0042).
      if (s.holds.get(candidate.taskId)) return undefined;
      return deps.taskWorkMachine(candidate.taskId, automation.needsAgent).machine;
    }
    if (!custom && automation.key !== SAIL_ORCHESTRATE && automation.key !== SAIL_REVIEW_PRS) return undefined;
    if (!candidate.projectId) return null;
    return deps.workMachine({ automation: automation.key, projectId: candidate.projectId }, automation.needsAgent)
      .machine;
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
    ...onBoard,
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
        runsWithoutComputer(automation) || RUNNER_AUTOMATIONS.has(automation.key) || automation.key === SAIL_ORCHESTRATE
      );
    },
    // Every project: the server runs a schedule's slots and its check script itself.
    looksAt: () => true,
    owns(candidate, automation) {
      // Not the board's pins: a scheduled automation's machine is where its runs go from here, not a machine's own.
      if (candidate.taskId && !onBoard.owns(candidate, automation)) return false;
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
 * A runner's: the board's task automations over the tasks it holds, and the scheduled automations pinned to it. With
 * `board` (how long the board has been away), also Orchestrate's standby over the tasks it holds while the board is
 * away: its check waits `STANDBY_AWAY_SLOTS` of the project's interval, this only the shortest one's. A machine of a
 * Cortex (`ofCortex`) holds no tasks (ADR 0042), so it has no standby either: Cortex runs every task's Sail.
 */
export function runnerPlacement(
  services: () => Services,
  instanceId: string,
  board?: Pick<BridgeChannel, "awayMs" | "untilBoardPolls">,
  ofCortex: () => boolean = () => false,
): Placement {
  const standby = (automation: Automation): Standby | null => {
    if (!board || automation.key !== SAIL_ORCHESTRATE || ofCortex()) return null;
    const awayMs = board.awayMs();
    if (awayMs < STANDBY_AWAY_SLOTS * MIN_EVERY_MINUTES * 60_000) return null;
    return { awayMs, signal: board.untilBoardPolls() };
  };
  /**
   * Whether work without a task is this machine's: what a cloud server gave it (ADR 0032), else what a board at home
   * pinned to it.
   */
  const ownsWork = (automation: Automation, custom: CustomAutomation | null, projectId: string): boolean =>
    services().runnerSail.ownsWork(automation.key, projectId) ?? custom?.machineId === instanceId;
  return {
    standby,
    runsHere(automation) {
      if (RUNNER_AUTOMATIONS.has(automation.key)) return true;
      if (automation.key === SAIL_ORCHESTRATE) return standby(automation) !== null;
      return customOf(services(), automation.key) !== null;
    },
    looksAt(automation, projectId) {
      const custom = customOf(services(), automation.key);
      return custom?.trigger.kind !== "schedule" || ownsWork(automation, custom, projectId);
    },
    // A board on a computer reviews them itself; a cloud server gives each project's to one machine.
    reviewsOthersIn: (projectId) => services().runnerSail.ownsWork(SAIL_REVIEW_PRS, projectId) === true,
    owns(candidate, automation) {
      const s = services();
      if (candidate.taskId) {
        return s.workingCopies.role(candidate.taskId) === "held" && !s.workingCopies.leaving(candidate.taskId);
      }
      // The standby's look over a project, which covers only the tasks held here (orchestrate.ts).
      if (automation.key === SAIL_ORCHESTRATE) return standby(automation) !== null;
      return candidate.projectId != null && ownsWork(automation, customOf(s, automation.key), candidate.projectId);
    },
  };
}
