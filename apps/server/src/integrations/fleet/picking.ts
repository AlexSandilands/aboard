import { pickMachine, READING_STALE_AFTER_MS, type MachinePick, type PickCandidate } from "@repo/contracts";
import { machineRoomOf } from "../../sail/automations/startPlanned.ts";
import { machineAgentHold } from "../../sail/limits.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";
import { HELD } from "./workWait.ts";

// Which machine a cloud board gives a task on Any machine (docs/features/fleet.md#any-machine, ADR 0039): every machine
// it has, as contracts' pickMachine sees them, picked from with the latest word of each. Asked as Start planned looks
// for what to start, again right before the hand-over, and for the panel's preview.

export type PickFleet = Pick<FleetIntegration, "waitFor" | "can" | "checkouts" | "clonesProjects" | "reading">;

/** Who the pick is for: Sail's start, which the machine's limits hold, or a session the user starts by hand. */
export interface PickFor {
  byHand?: boolean;
}

/**
 * Each machine the board has, as a candidate for the task. `roomOf` is how many more tasks the board may give a machine
 * now: its room (machineRoom) unless the caller has already counted some of it out for other tasks this pass. For Sail,
 * a machine in its quiet hours or past a daily cap is passed over: Cortex starts the agent there itself (ADR 0042), so
 * nothing else holds it to them, as `workPickCandidates` does for work without a task. Its room covers concurrency.
 */
export function pickCandidates(
  services: Services,
  fleet: PickFleet,
  taskId: string,
  now: Date,
  roomOf?: (machineId: string) => number,
  { byHand = false }: PickFor = {},
): PickCandidate[] {
  const project = services.projects.get(services.tasks.summary(taskId).projectId);
  const lettingGo = new Set([
    ...services.holds.lettingGo(taskId).map((l) => l.machineId),
    ...services.holds.stillToTell(taskId),
  ]);
  return services.fleet.list().map((machine) => {
    const { id, name } = machine;
    const load = fleet.reading(id);
    const base = machineRoomOf(services, id, now);
    const room = roomOf ? roomOf(id) : base.room;
    const hold = byHand ? null : machineAgentHold(services, id, now);
    const held = hold && hold !== "concurrency" ? { detail: HELD[hold](name) } : null;
    return {
      id,
      name,
      wait: waitOf(services, fleet, taskId, id, name, project, lettingGo) ?? held,
      asksGoAhead: fleet.can(id, "goAhead") === true,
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
  const choosesFolders = fleet.can(machineId, "checkouts") !== false && !fleet.clonesProjects(machineId);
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
  forWhom: PickFor = {},
): MachinePick {
  return pickMachine(pickCandidates(services, fleet, taskId, now, roomOf, forWhom));
}
