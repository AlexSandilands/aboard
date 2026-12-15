import { notStartedYet } from "@repo/contracts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import type { Core } from "./core.ts";
import type { HoldsService } from "./holds.ts";
import type { MachinePicksService } from "./machinePicks.ts";
import type { TasksService } from "./types.ts";

// What the board does about a machine it hears nothing from (docs/features/fleet.md#disconnected-machines). Who decides
// that one is gone is integrations/fleet/contact.ts; this is what follows, and what is remembered of it.

/** Who writes these entries in the Logbook: nobody asked for them. */
const BOARD_ACTOR = "board";

export interface DisconnectsService {
  /**
   * The machine has been quiet for too long: each unfinished task it holds needs the user, and has Sail turned off so
   * that nothing starts on it when the machine returns. The tasks stay the machine's. A task it was picked for on Any
   * machine and hasn't had the go-ahead to start is taken back instead, with its Sail flag as it was, for the next start
   * to pick another (ADR 0039). Does nothing for a machine already counted as disconnected, or removed. True when it just
   * became so.
   */
  disconnected(machineId: string): boolean;
  /** The machine is heard from again: the flags go. Sail stays off until the user turns it on. True when it was gone. */
  reconnected(machineId: string): boolean;
}

export function createDisconnectsService(
  core: Core,
  /** The held-edit wrapped tasks: turning Sail off travels to the machine, which has Sail of its own. */
  deps: {
    tasks: () => Pick<TasksService, "update">;
    holds: () => Pick<HoldsService, "forceRelease">;
    machinePicks: () => Pick<MachinePicksService, "mustAsk">;
  },
): DisconnectsService {
  const { repos } = core;

  const unfinished = (machineId: string): TaskRecord[] =>
    repos.tasks
      .getMany(repos.holds.forMachine(machineId).map((hold) => hold.taskId))
      .filter((task) => task.status !== "done" && task.archivedAt === null);

  return {
    disconnected(machineId) {
      return core.write((fx) => {
        const machine = repos.fleet.get(machineId);
        if (!machine || machine.disconnectedAt) return false;
        repos.fleet.update({ ...machine, disconnectedAt: core.now().toISOString() });
        for (const task of unfinished(machineId)) {
          // Picked and never told it may start: nothing can have started on it there, so it goes back to be picked
          // again. Asked in this write, so the machine's question for the go-ahead comes before or after, never between.
          if (notStartedYet(task.status) && deps.machinePicks().mustAsk(task.id, machineId)) {
            deps.holds().forceRelease(task.id, BOARD_ACTOR);
            fx.log(task.id, BOARD_ACTOR, "machine_pick_lost", {
              machine: machine.name,
              lastSeenAt: machine.lastSeenAt,
            });
            fx.task(task.id);
            continue;
          }
          const sailOff = task.sail === true;
          fx.log(task.id, BOARD_ACTOR, "machine_disconnected", {
            machine: machine.name,
            lastSeenAt: machine.lastSeenAt,
            sailOff,
          });
          if (sailOff) deps.tasks().update(task.id, { sail: false }, BOARD_ACTOR);
          fx.task(task.id);
        }
        return true;
      });
    },

    reconnected(machineId) {
      // Asked with every answer of a machine's, nearly always for nothing.
      if (!repos.fleet.get(machineId)?.disconnectedAt) return false;
      return core.write((fx) => {
        const machine = repos.fleet.get(machineId);
        if (!machine?.disconnectedAt) return false;
        repos.fleet.update({ ...machine, disconnectedAt: null });
        for (const task of unfinished(machineId)) {
          fx.log(task.id, BOARD_ACTOR, "machine_reconnected", { machine: machine.name });
          fx.task(task.id);
        }
        return true;
      });
    },
  };
}
