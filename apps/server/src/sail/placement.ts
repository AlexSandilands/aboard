import {
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  customAutomationId,
  type CustomAutomation,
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
 * about the board (its lanes, digests, recurring tasks, other people's PRs, Orchestrate's look over a project) and
 * stay there.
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
 * holds. Orchestrate and Task sessions aren't among them, since the board's own look over a project starts the first.
 */
const CLOUD_MACHINE_AUTOMATIONS: ReadonlySet<string> = new Set([
  SAIL_START_PLANNED,
  SAIL_REVIEW_PRS,
  SAIL_FIX_PRS,
  SAIL_MERGE_EPIC_PRS,
]);

/** Whether an automation can be switched on at a cloud server: it runs there, or on the machines it hands tasks to. */
export const runsFromCloud = (automation: Pick<Automation, "key" | "needsAgent">): boolean =>
  runsWithoutComputer(automation) || CLOUD_MACHINE_AUTOMATIONS.has(automation.key);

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
 * A task on its way to a machine (`handingOver`) is left alone too: a start here meanwhile would hand it over twice.
 */
export function boardPlacement(
  services: () => Services,
  runsSail: (machineId: string) => boolean | null,
  handingOver: (taskId: string) => boolean = () => false,
): Placement {
  return {
    runsHere: () => true,
    owns(candidate, automation) {
      const s = services();
      if (candidate.taskId) {
        if (handingOver(candidate.taskId)) return false;
        const hold = s.holds.get(candidate.taskId);
        return !hold || runsSail(hold.machineId) === false;
      }
      const pinned = customOf(s, automation.key)?.machineId;
      // Pinned to a machine the board no longer has, or one that doesn't run Sail (a runner from before it): it
      // runs here, rather than nowhere.
      return !pinned || !s.fleet.list().some((m) => m.id === pinned) || runsSail(pinned) === false;
    },
    handsOver(taskId) {
      const s = services();
      if (s.holds.get(taskId)) return false;
      const { machineId } = taskRunsOn(s, taskId);
      return machineId !== null && runsSail(machineId) !== false;
    },
  };
}

/**
 * A cloud server's (fleet.md#choosing-a-machine-on-cortex): a board's, less what starts an agent on it. Start planned
 * only hands tasks over, and only ones whose machine can take them now (`canTake`). One with no machine, or whose
 * machine is away, isn't a candidate yet, so it spends no attempt: the pass after its machine is back starts it.
 */
export function cloudPlacement(onBoard: Placement, canTake: (taskId: string) => boolean): Placement {
  return {
    ...onBoard,
    handsOverByRoom: true,
    runsHere: (automation) => runsWithoutComputer(automation) || automation.key === SAIL_START_PLANNED,
    owns: (candidate, automation) =>
      onBoard.owns(candidate, automation) &&
      (automation.key !== SAIL_START_PLANNED || (candidate.taskId != null && canTake(candidate.taskId))),
  };
}

/**
 * A runner's: the board's task automations over the tasks it holds, and the scheduled automations pinned to it. With
 * `board` (how long the board has been away), also Orchestrate's standby over the tasks it holds while the board is
 * away: its check waits `STANDBY_AWAY_SLOTS` of the project's interval, this only the shortest one's.
 */
export function runnerPlacement(
  services: () => Services,
  instanceId: string,
  board?: Pick<BridgeChannel, "awayMs" | "untilBoardPolls">,
): Placement {
  const standby = (automation: Automation): Standby | null => {
    if (!board || automation.key !== SAIL_ORCHESTRATE) return null;
    const awayMs = board.awayMs();
    if (awayMs < STANDBY_AWAY_SLOTS * MIN_EVERY_MINUTES * 60_000) return null;
    return { awayMs, signal: board.untilBoardPolls() };
  };
  return {
    standby,
    runsHere(automation) {
      if (RUNNER_AUTOMATIONS.has(automation.key)) return true;
      if (automation.key === SAIL_ORCHESTRATE) return standby(automation) !== null;
      const custom = customOf(services(), automation.key);
      if (!custom) return false;
      return custom.trigger.kind !== "schedule" || custom.machineId === instanceId;
    },
    owns(candidate, automation) {
      const s = services();
      if (candidate.taskId) {
        return s.workingCopies.role(candidate.taskId) === "held" && !s.workingCopies.leaving(candidate.taskId);
      }
      // The standby's look over a project, which covers only the tasks held here (orchestrate.ts).
      if (automation.key === SAIL_ORCHESTRATE) return standby(automation) !== null;
      return customOf(s, automation.key)?.machineId === instanceId;
    },
  };
}
