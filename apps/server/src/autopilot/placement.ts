import {
  AUTOPILOT_FIX_PRS,
  AUTOPILOT_MERGE_EPIC_PRS,
  AUTOPILOT_ORCHESTRATE,
  AUTOPILOT_REVIEW_PRS,
  AUTOPILOT_START_PLANNED,
  AUTOPILOT_TASK_SESSIONS,
  customAutomationId,
  type CustomAutomation,
} from "@repo/contracts";
import type { BridgeChannel } from "../integrations/machines/bridgeChannel.ts";
import { taskRunsOn } from "../services/runOn.ts";
import type { Services } from "../services/types.ts";
import { STANDBY_AWAY_SLOTS } from "./automations/orchestrate.ts";
import type { Automation, Candidate, Standby } from "./types.ts";

// Which server's Autopilot acts on what (docs/features/remote-machines.md#autopilot-on-the-machine). A machine that
// runs Autopilot itself does so for the tasks it holds and the scheduled automations pinned to it; the board does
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
  AUTOPILOT_START_PLANNED,
  AUTOPILOT_REVIEW_PRS,
  AUTOPILOT_FIX_PRS,
  AUTOPILOT_MERGE_EPIC_PRS,
  AUTOPILOT_TASK_SESSIONS,
]);

/** Decides, for one server's engine, which automations it runs and which of their candidates are its own. */
export interface Placement {
  runsHere(automation: Automation): boolean;
  owns(candidate: Candidate, automation: Automation): boolean;
  /** On a runner while its board is away, for Orchestrate: it runs as the board's stand-in. Null otherwise. */
  standby?(automation: Automation): Standby | null;
  /**
   * Whether starting this task here only hands it to the machine it is set to run on, whose own Autopilot then
   * starts it (remote-machines.md#handing-over-at-start). Such a start runs no agent here. A board's only.
   */
  handsOver?(taskId: string): boolean;
}

/** Orchestrate's shortest interval: the board is away for the standby no sooner than this many of them. */
const MIN_EVERY_MINUTES = 5;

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
 * A board's: everything, except the tasks held by a machine that runs Autopilot itself and the scheduled automations
 * pinned to a machine. `runsAutopilot` says whether a machine does: false for a runner from before it (the board then
 * sends that machine its runs, as it did), null while unknown, which counts as yes.
 * A task on its way to a machine (`handingOver`) is left alone too: a start here meanwhile would hand it over twice.
 */
export function boardPlacement(
  services: () => Services,
  runsAutopilot: (machineId: string) => boolean | null,
  handingOver: (taskId: string) => boolean = () => false,
): Placement {
  return {
    runsHere: () => true,
    owns(candidate, automation) {
      const s = services();
      if (candidate.taskId) {
        if (handingOver(candidate.taskId)) return false;
        const hold = s.holds.get(candidate.taskId);
        return !hold || runsAutopilot(hold.machineId) === false;
      }
      const pinned = customOf(s, automation.key)?.machineId;
      // Pinned to a machine the board no longer has, or one that doesn't run Autopilot (a runner from before it): it
      // runs here, rather than nowhere.
      return !pinned || !s.machines.list().some((m) => m.id === pinned) || runsAutopilot(pinned) === false;
    },
    handsOver(taskId) {
      const s = services();
      if (s.holds.get(taskId)) return false;
      const { machineId } = taskRunsOn(s, taskId);
      return machineId !== null && runsAutopilot(machineId) !== false;
    },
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
    if (!board || automation.key !== AUTOPILOT_ORCHESTRATE) return null;
    const awayMs = board.awayMs();
    if (awayMs < STANDBY_AWAY_SLOTS * MIN_EVERY_MINUTES * 60_000) return null;
    return { awayMs, signal: board.untilBoardPolls() };
  };
  return {
    standby,
    runsHere(automation) {
      if (RUNNER_AUTOMATIONS.has(automation.key)) return true;
      if (automation.key === AUTOPILOT_ORCHESTRATE) return standby(automation) !== null;
      const custom = customOf(services(), automation.key);
      if (!custom) return false;
      return custom.trigger.kind !== "schedule" || custom.machineId === instanceId;
    },
    owns(candidate, automation) {
      const s = services();
      if (candidate.taskId) return s.workingCopies.role(candidate.taskId) === "held";
      // The standby's look over a project, which covers only the tasks held here (orchestrate.ts).
      if (automation.key === AUTOPILOT_ORCHESTRATE) return standby(automation) !== null;
      return customOf(s, automation.key)?.machineId === instanceId;
    },
  };
}
