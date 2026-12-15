import { pickMachine, type MachinePick, type PickCandidate } from "@repo/contracts";
import { machineRoom } from "../../sail/automations/startPlanned.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";

// Which machine a cloud board gives a task on Any machine (docs/features/fleet.md#any-machine, ADR 0039): every machine
// it has, as contracts' pickMachine sees them, picked from with the latest word of each. Asked as Start planned looks
// for what to start, again right before the hand-over, and for the panel's preview.

export type PickFleet = Pick<FleetIntegration, "waitFor" | "can" | "checkouts" | "updatesWithApp" | "reading">;

/**
 * Each machine the board has, as a candidate for the task. `roomOf` is how many more tasks the board may give a machine
 * now: its room (machineRoom) unless the caller has already counted some of it out for other tasks this pass.
 */
export function pickCandidates(
  services: Services,
  fleet: PickFleet,
  taskId: string,
  now: Date,
  roomOf: (machineId: string) => number = (id) => machineRoom(services, id, now),
): PickCandidate[] {
  const project = services.projects.get(services.tasks.summary(taskId).projectId);
  const lettingGo = new Set(services.holds.lettingGo(taskId).map((l) => l.machineId));
  return services.fleet.list().map((machine) => {
    const { id, name } = machine;
    const load = fleet.reading(id);
    const said = load?.reading.freeSlots;
    return {
      id,
      name,
      wait: waitOf(services, fleet, taskId, id, name, project, lettingGo),
      asksGoAhead: fleet.can(id, "goAhead") === true,
      freeSlots: Math.max(0, Math.min(roomOf(id), said ?? Number.POSITIVE_INFINITY)),
      load,
      alwaysOn: services.fleet.alwaysOn(id, now),
    };
  });
}

function waitOf(
  services: Services,
  fleet: PickFleet,
  taskId: string,
  machineId: string,
  name: string,
  project: ReturnType<Services["projects"]["get"]>,
  lettingGo: ReadonlySet<string>,
): { detail: string } | null {
  const wait = fleet.waitFor(machineId, project);
  if (wait) return wait;
  // As canTakeNow asks of a pinned task: a hand-over would only be refused.
  if (fleet.can(machineId, "sail") === null) return { detail: `${name} hasn't said yet what it can do` };
  const choosesFolders = fleet.can(machineId, "checkouts") !== false && !fleet.updatesWithApp(machineId);
  if (choosesFolders && fleet.checkouts(machineId) === null) {
    return { detail: `${name} hasn't said yet which projects it has` };
  }
  // It lost the task and still has its copy: it gets it back once it has let go.
  if (lettingGo.has(machineId) || services.machinePicks.stillHasCopy(taskId, machineId)) {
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
  return pickMachine(pickCandidates(services, fleet, taskId, now, roomOf));
}
