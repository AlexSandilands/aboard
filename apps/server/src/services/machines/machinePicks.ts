import { taskLabel } from "@repo/contracts";
import type { MachinePickRecord } from "../../db/repos/machinePicks.ts";
import { AppError } from "../../errors.ts";
import type { Core } from "../core.ts";

// The machine a cloud board picked for a task on Any machine (docs/features/fleet.md#any-machine, ADR 0039). Who picks
// is fleet/cortex/picking.ts, by contracts' pickMachine; this keeps what was picked. The board picks as it sends
// the start, so the machine never has to ask whether it may begin.

/** Who writes these entries in the Logbook: nobody asked for them. */
const BOARD_ACTOR = "board";

/** A pick that stands: the task is with that machine, or on its way to it. */
export interface StandingPick {
  machineId: string;
  machineName: string;
  reason: string;
  pickedAt: string;
}

export interface MachinePicksService {
  /** The task's pick, standing or not; null when it was never picked. */
  get(taskId: string): MachinePickRecord | null;
  /** The pick that stands; null before one, and once its machine lost the task or its hand-over failed. */
  standing(taskId: string): StandingPick | null;
  /**
   * Records the machine picked for the task as its hand-over begins, with why, in the Logbook. Refused once a machine
   * holds the task: another start handed it over first, and its pick stands.
   */
  picked(taskId: string, machine: { id: string; name: string }, reason: string, opts?: { actor?: string }): void;
  /** The hand-over to the picked machine didn't come about: the next start picks again. */
  failed(taskId: string, machineId: string): void;
  /**
   * After a restart: a pick whose hand-over the restart cut short, so its machine never came to hold the task, no longer
   * stands, and the next start picks again. Left standing, it would keep the task on a machine that may never come back.
   * Returns the tasks it let go of.
   */
  recover(): string[];
}

export function createMachinePicksService(core: Core): MachinePicksService {
  const { repos } = core;

  const standing = (taskId: string): StandingPick | null => {
    const pick = repos.machinePicks.get(taskId);
    if (!pick?.machineId) return null;
    return {
      machineId: pick.machineId,
      machineName: pick.machineName,
      reason: pick.reason,
      pickedAt: pick.pickedAt,
    };
  };

  return {
    get: (taskId) => repos.machinePicks.get(taskId),
    standing,

    picked(taskId, machine, reason, opts = {}) {
      core.write((fx) => {
        const hold = repos.holds.get(taskId);
        if (hold) {
          const task = repos.tasks.get(taskId);
          const holder = repos.fleet.get(hold.machineId)?.name ?? "a machine";
          throw new AppError("CONFLICT", `${task ? taskLabel(task) : "The task"} is already with ${holder}`);
        }
        repos.machinePicks.put({
          taskId,
          machineId: machine.id,
          machineName: machine.name,
          reason,
          pickedAt: core.now().toISOString(),
        });
        fx.log(taskId, opts.actor ?? BOARD_ACTOR, "machine_picked", { machine: machine.name, reason });
        fx.task(taskId);
      });
    },

    failed(taskId, machineId) {
      core.write((fx) => {
        const pick = repos.machinePicks.get(taskId);
        if (pick?.machineId !== machineId) return;
        // A machine that holds the task may have started it: that pick stands. One whose hand-over never came about
        // doesn't.
        if (repos.holds.get(taskId)?.machineId === machineId) return;
        repos.machinePicks.put({ ...pick, machineId: null });
        fx.task(taskId);
      });
    },

    recover() {
      return core.write((fx) => {
        const cut = repos.machinePicks.standingUnheld();
        for (const taskId of cut) {
          repos.machinePicks.put({ ...repos.machinePicks.get(taskId)!, machineId: null });
          fx.task(taskId);
        }
        return cut;
      });
    },
  };
}
