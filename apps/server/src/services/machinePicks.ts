import { taskLabel } from "@repo/contracts";
import type { MachinePickRecord } from "../db/repos/machinePicks.ts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";

// The machine a cloud board picked for a task on Any machine, and the go-ahead that machine asks for before it first
// starts it (docs/features/fleet.md#any-machine, ADR 0039). Who picks is integrations/fleet/picking.ts, by contracts'
// pickMachine; this keeps what was picked, and decides the go-ahead and a pick lost before it in one write each, so the
// board never does both.

/** Who writes these entries in the Logbook: nobody asked for them. */
const BOARD_ACTOR = "board";

/** A pick that stands: the task is with that machine, or on its way to it. */
export interface StandingPick {
  machineId: string;
  machineName: string;
  reason: string;
  pickedAt: string;
  goAheadAt: string | null;
}

export type GoAhead = { given: true } | { given: false; why: string };

export interface MachinePicksService {
  /** The task's pick, standing or not; null when it was never picked. */
  get(taskId: string): MachinePickRecord | null;
  /** The pick that stands; null before one, and once its machine lost the task or its hand-over failed. */
  standing(taskId: string): StandingPick | null;
  /**
   * Records the machine picked for the task as its hand-over begins, with why, in the Logbook. `goAhead`: the start is
   * the user's own, so the machine needs to ask nothing. Refused once a machine holds the task: another start handed it
   * over first, and its pick stands.
   */
  picked(
    taskId: string,
    machine: { id: string; name: string },
    reason: string,
    opts?: { goAhead?: boolean; actor?: string },
  ): void;
  /** The hand-over to the picked machine didn't come about: the next start picks again. */
  failed(taskId: string, machineId: string): void;
  /**
   * The machine asks whether it may first start the task. Yes while it holds the task, said once in the Logbook and
   * the same again after. No once the board took it back: it was picked again, or the user took it.
   */
  goAhead(taskId: string, machineId: string): GoAhead;
  /** Whether the machine, which holds the task, would have to ask before starting it now. */
  mustAsk(taskId: string, machineId: string): boolean;
  /** Whether the machine lost the task before its go-ahead, so that it can't have started anything on it. */
  lostBeforeGoAhead(taskId: string, machineId: string): boolean;
  /**
   * Whether the machine lost the task before its go-ahead and hasn't heard so yet: it still has its copy, so it isn't
   * picked for the task again until it lets go.
   */
  stillHasCopy(taskId: string, machineId: string): boolean;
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
      goAheadAt: pick.goAheadAt,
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
        const before = repos.machinePicks.get(taskId);
        const at = core.now().toISOString();
        const again = (before?.dropped.length ?? 0) > 0;
        repos.machinePicks.put({
          taskId,
          machineId: machine.id,
          machineName: machine.name,
          reason,
          pickedAt: at,
          goAheadAt: opts.goAhead ? at : null,
          // Picked again, it has let go: it is no longer one that lost the task before the go-ahead.
          dropped: (before?.dropped ?? []).filter((id) => id !== machine.id),
        });
        fx.log(taskId, opts.actor ?? BOARD_ACTOR, "machine_picked", { machine: machine.name, reason, again });
        fx.task(taskId);
      });
    },

    failed(taskId, machineId) {
      core.write((fx) => {
        const pick = repos.machinePicks.get(taskId);
        if (pick?.machineId !== machineId) return;
        // A machine that holds the task with its go-ahead may have started it: that pick stands. One given with the
        // user's own start whose hand-over never came about doesn't.
        if (pick.goAheadAt && repos.holds.get(taskId)?.machineId === machineId) return;
        repos.machinePicks.put({ ...pick, machineId: null });
        fx.task(taskId);
      });
    },

    goAhead(taskId, machineId) {
      return core.write((fx): GoAhead => {
        const task = repos.tasks.get(taskId);
        if (!task) return { given: false, why: "The task is no longer on the board" };
        const hold = repos.holds.get(taskId);
        const machine = repos.fleet.get(machineId);
        if (hold?.machineId !== machineId) {
          return {
            given: false,
            why: `The board took ${taskLabel(task)} back from ${machine?.name ?? "this machine"}: don't start it`,
          };
        }
        const pick = repos.machinePicks.get(taskId);
        // A task pinned to this machine, or one the user started here: nothing to decide.
        if (pick?.machineId !== machineId || pick.goAheadAt) return { given: true };
        repos.machinePicks.put({ ...pick, goAheadAt: core.now().toISOString() });
        fx.log(taskId, BOARD_ACTOR, "machine_go_ahead", { machine: machine?.name ?? pick.machineName });
        fx.task(taskId);
        return { given: true };
      });
    },

    mustAsk(taskId, machineId) {
      const pick = standing(taskId);
      return pick?.machineId === machineId && pick.goAheadAt === null;
    },

    lostBeforeGoAhead(taskId, machineId) {
      return repos.machinePicks.get(taskId)?.dropped.includes(machineId) ?? false;
    },

    stillHasCopy(taskId, machineId) {
      return (
        (repos.machinePicks.get(taskId)?.dropped.includes(machineId) ?? false) &&
        repos.holds.lostOf(taskId).some((lost) => lost.machineId === machineId)
      );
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
