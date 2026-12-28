import {
  pickMachine,
  READING_STALE_AFTER_MS,
  taskTarget,
  type MachinePick,
  type PickCandidate,
  type TaskTarget,
} from "@repo/contracts";
import { machineRoomOf } from "../../sail/capacity.ts";
import type { Services } from "../../services/types.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import type { FleetIntegration } from "./index.ts";
import { leftOut, machinesFor, noneFor, type PickedFor } from "./pickAmong.ts";

// Which machine a cloud board gives a task on Any machine (docs/features/fleet.md#any-machine, ADR 0039): every machine
// it has, or those the task's list leaves (pickAmong.ts), as contracts' pickMachine sees them, picked from with the latest word of each. Asked as Start planned looks
// for what to start, again right before the hand-over, and for the panel's preview.

export type PickFleet = Pick<FleetIntegration, "waitFor" | "can" | "checkouts" | "clonesProjects" | "reading">;

/**
 * Each machine the task may go to, as a candidate for it. `roomOf` is how many more tasks the board may give a machine
 * now: its room (machineRoom) unless the caller has already counted some of it out for other tasks this pass.
 */
export function pickCandidates(
  services: Services,
  fleet: PickFleet,
  taskId: string,
  now: Date,
  roomOf?: (machineId: string) => number,
  chosen: PickedFor = taskRunsOn(services, taskId),
): PickCandidate[] {
  const task = services.tasks.summary(taskId);
  const project = services.projects.get(task.projectId);
  const target = taskTarget(task);
  const lettingGo = new Set(services.holds.stillToTell(taskId));
  return machinesFor(services, chosen).map((machine) => {
    const { id, name } = machine;
    const load = fleet.reading(id);
    const base = machineRoomOf(services, id, now);
    const room = roomOf ? roomOf(id) : base.room;
    return {
      id,
      name,
      wait: leftOut(services, machine, chosen) ?? waitOf(fleet, id, name, project, target, lettingGo),
      freeSlots: Math.max(0, Math.min(room, saidFree(load, base.pending + Math.max(0, base.room - room)))),
      load,
      alwaysOn: services.fleet.alwaysOn(id, now),
    };
  });
}

/**
 * How many more tasks the machine says it can start, less `given`: what the board handed it, or counted out for it this
 * pass, that it hasn't started, which its own count (agents at work) doesn't know of. A stale reading says nothing
 * here: it only loses ties (ADR 0039), so the board's room decides alone.
 */
function saidFree(load: ReturnType<PickFleet["reading"]>, given: number): number {
  const said = load && load.ageMs <= READING_STALE_AFTER_MS ? load.reading.freeSlots : undefined;
  return said === undefined ? Number.POSITIVE_INFINITY : said - given;
}

function waitOf(
  fleet: PickFleet,
  machineId: string,
  name: string,
  project: ReturnType<Services["projects"]["get"]>,
  target: TaskTarget,
  lettingGo: ReadonlySet<string>,
): { detail: string } | null {
  const wait = fleet.waitFor(machineId, project, undefined, target);
  if (wait) return wait;
  // As canTakeNow asks of a pinned task: a hand-over would only be refused.
  if (fleet.can(machineId, "sail") === null) return { detail: `${name} hasn't said yet what it can do` };
  const choosesFolders = fleet.can(machineId, "checkouts") !== false && !fleet.clonesProjects(machineId);
  if (choosesFolders && fleet.checkouts(machineId) === null) {
    return { detail: `${name} hasn't said yet which projects it has` };
  }
  // It lost the task and still has its copy: it gets it back once it has let go.
  if (lettingGo.has(machineId)) {
    return { detail: `${name} hasn't let go of this task yet` };
  }
  return null;
}

/** The machine for the task now, with why; or why none can take it. */
export function pickFor(
  services: Services,
  fleet: PickFleet,
  taskId: string,
  now: Date,
  roomOf?: (machineId: string) => number,
): MachinePick {
  const chosen = taskRunsOn(services, taskId);
  return pickMachine(pickCandidates(services, fleet, taskId, now, roomOf, chosen), noneFor(chosen));
}
