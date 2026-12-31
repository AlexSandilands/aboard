import {
  CHOOSE_A_MACHINE,
  MACHINE_REMOVED,
  NO_REPOSITORY,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  customAutomationId,
  folderLeftOut,
  listAllows,
  machineListText,
  customAutomationKey,
  nextScheduleSlot,
  pickMachine,
  PROVIDERS,
  READING_STALE_AFTER_MS,
  type CustomTrigger,
  type MachineList,
  type MachinePick,
  type PickCandidate,
  type ProviderId,
  type RunMachine,
  type SailPlace,
  type SailWork,
  type WorkWait,
  taskTarget,
  type TaskTarget,
} from "@repo/contracts";
import { machineRoomOf } from "../../sail/capacity.ts";
import { machineAgentsFull } from "../../sail/limits.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";
import { leftOut, machinesFor, noneFor, type PickedFor } from "./pickAmong.ts";
import { mcpProvidersFor, mcpRankOf } from "./userMcp.ts";

// Where a cloud server sends each run of work without a task, and why it doesn't run now (ADRs 0032, 0044): the machine
// named for it, waited for while it can't take it; on Any machine or a list, the one picked for this run; nothing while
// nobody chose one. Asked before anything is recorded, so what waits is no run and fails nothing.

/** What a command or a script can do without. */
const FOR_AGENTS: ReadonlySet<WorkWait["reason"]> = new Set(["signed-out", "t3", "no-provider"]);

type Reach = Pick<FleetIntegration, "waitFor" | "can">;
export type WorkFleet = Reach & Pick<FleetIntegration, "reading">;

/** The machine a run goes to now, or why none can take it. */
export type WorkMachine = { machine: RunMachine; wait: null } | { machine: null; wait: WorkWait };

/** Why `machineId` can't take work in the project now, or null when it can. */
export function machineWorkWait(
  services: Services,
  fleet: Reach,
  machineId: string,
  projectId: string,
  needsAgent: boolean,
  /** The providers it can run on; those the board has in use when absent. */
  providers?: readonly ProviderId[],
  /** The target branch of the task the run is for. */
  target?: TaskTarget,
): WorkWait | null {
  const wait = fleet.waitFor(machineId, services.projects.get(projectId), providers, target);
  if (wait && (needsAgent || !FOR_AGENTS.has(wait.reason))) {
    if (wait.reason !== "signed-out" || !providers) return wait;
    // Another agent may well be signed in there: these are the ones it can run on.
    const labels = providers.map((id) => PROVIDERS[id].label);
    const { name } = services.fleet.get(machineId);
    const who = labels.length === 1 ? `${labels[0]} isn't` : `None of ${labels.join(", ")} is`;
    return { reason: wait.reason, detail: `${who} signed in on ${name}` };
  }
  // Until it has answered, what it can do isn't known: its connection is said to be the reason above.
  if (fleet.can(machineId, "projectWork") === false) {
    return { reason: "update", detail: "it needs an update first" };
  }
  return null;
}

/**
 * The providers one automation's runs in the project are held to, for `machineWorkWait`: those that can use the MCP
 * servers its tools name. What the board has in use says nothing of them, as each machine may have the servers in
 * another provider. Undefined for any other automation.
 */
const heldTo = (services: Services, automation: string | undefined, projectId: string) => {
  const providers = automation ? mcpProvidersFor(services, automation, projectId) : null;
  // None that is on can: the run says so itself, naming what it needs.
  return providers?.length ? providers : undefined;
};

/** What a pick goes by of a machine, whatever the work. */
interface Slots {
  load: PickCandidate["load"];
  room: number;
  alwaysOn: boolean;
  /** Its limit on agents is reached. */
  full: boolean;
}

/** Each machine's slots as things are now, read once: for one pick, or for several made together. */
function slotsNow(services: Services, fleet: WorkFleet, now: Date): (machineId: string) => Slots {
  const kept = new Map<string, Slots>();
  return (id) => {
    const slots = kept.get(id) ?? {
      load: fleet.reading(id),
      room: machineRoomOf(services, id, now).room,
      alwaysOn: services.fleet.alwaysOn(id, now),
      full: machineAgentsFull(services, id, now),
    };
    kept.set(id, slots);
    return slots;
  };
}

/**
 * Each machine as a candidate for one run of work in the project on Any machine, or each a list leaves (`chosen`), as
 * pickCandidates sees one for a task: what it can't do now (`machineWorkWait`), and its free slots by its room across every board and what it said itself.
 * A command or script takes no agent slot, so only its readiness and load tell machines apart. Cortex holds a run to
 * the machine's limit itself (the engine's `machineAgentsFull`), so a full machine is passed over for one that can start
 * it.
 */
export function workPickCandidates(
  services: Services,
  fleet: WorkFleet,
  projectId: string,
  needsAgent: boolean,
  now: Date,
  providers?: readonly ProviderId[],
  target?: TaskTarget,
  chosen: PickedFor = {},
  slotsOf = slotsNow(services, fleet, now),
): PickCandidate[] {
  return machinesFor(services, chosen).map(({ id, name }) => {
    const { load, room, alwaysOn, full: agentsFull } = slotsOf(id);
    const said = load && load.ageMs <= READING_STALE_AFTER_MS ? load.reading.freeSlots : undefined;
    const full = needsAgent && agentsFull;
    return {
      id,
      name,
      wait:
        leftOut(services, { id, name }, chosen) ??
        machineWorkWait(services, fleet, id, projectId, needsAgent, providers, target) ??
        (full ? { detail: `${name} has no free slot` } : null),
      freeSlots: needsAgent ? Math.max(0, Math.min(room, said ?? Number.POSITIVE_INFINITY)) : 1,
      load,
      alwaysOn,
    };
  });
}

/**
 * The machine one run of work in the project goes to on Any machine, with why; or why none can take it. For an
 * automation whose tools name the user's own MCP servers, one that can take it and has them goes first: on the first
 * provider in the Providers page's order that any of them has them in.
 */
export function pickForWork(
  services: Services,
  fleet: WorkFleet,
  projectId: string,
  needsAgent: boolean,
  now: Date,
  automation?: string,
  target?: TaskTarget,
  chosen: PickedFor = {},
  slotsOf = slotsNow(services, fleet, now),
): MachinePick {
  const held = heldTo(services, automation, projectId);
  const candidates = workPickCandidates(services, fleet, projectId, needsAgent, now, held, target, chosen, slotsOf);
  const works = (machineId: string, provider: ProviderId) =>
    machineWorkWait(services, fleet, machineId, projectId, true, [provider], target) === null;
  const rank = needsAgent && automation ? mcpRankOf(services, automation, projectId, works) : null;
  if (rank) {
    const ranked = candidates.flatMap((candidate) => {
      const at = rank(candidate.id);
      return at === null ? [] : [{ candidate, at }];
    });
    for (const wanted of [...new Set(ranked.map((r) => r.at))].sort((a, b) => a - b)) {
      const pick = pickMachine(ranked.filter((r) => r.at === wanted).map((r) => r.candidate));
      if (pick.machineId !== null) return pick;
    }
  }
  return pickMachine(candidates, noneFor(chosen));
}

const named = (services: Services, machineId: string): RunMachine => ({
  id: machineId,
  name: services.fleet.get(machineId).name,
});

/** This machine if it can take work in the project now, else why not. */
export function namedWorkMachine(
  services: Services,
  fleet: WorkFleet,
  machineId: string,
  projectId: string,
  needsAgent: boolean,
): WorkMachine {
  if (!services.fleet.list().some((m) => m.id === machineId)) {
    return { machine: null, wait: { reason: "no-machine", detail: MACHINE_REMOVED } };
  }
  const wait = machineWorkWait(services, fleet, machineId, projectId, needsAgent);
  return wait ? { machine: null, wait } : { machine: named(services, machineId), wait: null };
}

/** A named machine if it can take the work now; else Any machine's pick; else why neither. */
function machineFor(
  services: Services,
  fleet: WorkFleet,
  choice: { machineId: string | null; any: boolean; list?: MachineList },
  projectId: string,
  needsAgent: boolean,
  now: Date,
  automation?: string,
  target?: TaskTarget,
  slotsOf?: (machineId: string) => Slots,
): WorkMachine {
  if (choice.machineId) {
    const held = heldTo(services, automation, projectId);
    const wait = machineWorkWait(services, fleet, choice.machineId, projectId, needsAgent, held, target);
    return wait ? { machine: null, wait } : { machine: named(services, choice.machineId), wait: null };
  }
  if (choice.any) {
    const pick = pickForWork(services, fleet, projectId, needsAgent, now, automation, target, choice, slotsOf);
    return pick.machineId
      ? { machine: named(services, pick.machineId), wait: null }
      : { machine: null, wait: { reason: "none-free", detail: pick.reason } };
  }
  return { machine: null, wait: { reason: "no-machine", detail: CHOOSE_A_MACHINE } };
}

/**
 * Why no machine can work in the project at all: it has no repository to clone and no folder on a machine
 * (cortex.md#projects-by-machine-and-folder), or its folder's machine was removed. Null when one may.
 */
function folderWait(services: Services, projectId: string): WorkWait | null {
  const { repository, onMachine } = services.projects.get(projectId);
  if (onMachine) {
    const known = services.fleet.list().some((m) => m.id === onMachine.machineId);
    return known ? null : { reason: "no-machine", detail: MACHINE_REMOVED };
  }
  return repository === null ? { reason: "no-repository", detail: NO_REPOSITORY } : null;
}

/** Where one run of an automation's work in a project goes now (ADR 0044). */
export function workMachine(
  services: Services,
  fleet: WorkFleet,
  { automation, projectId }: SailWork,
  needsAgent: boolean,
  now = new Date(),
  slotsOf?: (machineId: string) => Slots,
): WorkMachine {
  const early = folderWait(services, projectId);
  if (early) return { machine: null, wait: early };
  // A machine that ran it by itself before ADR 0044 acts on it until it has let go, so nothing else does meanwhile.
  const owner = services.workPlaces.ownerOf(automation, projectId);
  const before = owner ? services.fleet.list().find((m) => m.id === owner) : undefined;
  if (before) {
    return { machine: null, wait: { reason: "letting-go", detail: `Waiting for ${before.name} to let go of it` } };
  }
  const place = services.workPlaces.placeOf(automation, projectId);
  if (place.leftOut) return { machine: null, wait: { reason: "left-out", detail: folderLeftOut(place.machineName!) } };
  return machineFor(services, fleet, place, projectId, needsAgent, now, automation, undefined, slotsOf);
}

/**
 * Where a run of an automation set off by a task goes when no machine holds the task: the task's own choice, else the
 * machine it ran on, else its epic's or project's; on Any machine or a list, a pick for the run. A machine it ran on that
 * a list leaves out, or that only takes tasks it is picked for, isn't gone back to.
 */
export function taskWorkMachine(
  services: Services,
  fleet: WorkFleet,
  taskId: string,
  needsAgent: boolean,
  now = new Date(),
  automation?: string,
): WorkMachine {
  const task = services.tasks.summary(taskId);
  const target = taskTarget(task);
  const early = folderWait(services, task.projectId);
  if (early) return { machine: null, wait: early };
  const where = taskRunsOn(services, taskId);
  // A folder on a machine is worked on there only, whatever the task ran on before it was pointed there. A task or an epic
  // moved here keeps its list, which may leave that machine out: then it is worked on nowhere.
  const { onMachine } = services.projects.get(task.projectId);
  if (onMachine) {
    const { machineId } = onMachine;
    if (!listAllows(where.list, machineId)) {
      const detail = folderLeftOut(services.fleet.get(machineId).name, "task");
      return { machine: null, wait: { reason: "left-out", detail } };
    }
    return machineFor(services, fleet, { machineId, any: false }, task.projectId, needsAgent, now, automation, target);
  }
  const ranOn = task.ranOn?.machineId;
  const before = where.source === "task" ? undefined : services.fleet.list().find((m) => m.id === ranOn);
  const goesBack = before && listAllows(where.list, before.id) && !leftOut(services, before, where);
  const choice = goesBack ? { machineId: before.id, any: false } : where;
  return machineFor(services, fleet, choice, task.projectId, needsAgent, now, automation, target);
}

/** Where an automation's work in a project runs, and why it doesn't now. */
export function sailPlace(
  services: Services,
  fleet: WorkFleet,
  { automation, projectId }: SailWork,
  now = new Date(),
  slotsOf?: (machineId: string) => Slots,
): SailPlace {
  const { machineId: namedId, any, list, source, picked } = services.workPlaces.placeOf(automation, projectId);
  const entry = services.sail.automations().find((a) => a.key === automation);
  const needsAgent = entry?.needsAgent ?? true;
  const { machine, wait } = workMachine(services, fleet, { automation, projectId }, needsAgent, now, slotsOf);
  const machineId = machine?.id ?? namedId;
  const resolved = entry ? services.sail.resolve(entry, projectId) : null;
  const on =
    entry !== undefined &&
    ((resolved?.enabled ?? false) || services.sail.projectsWithEpicOn(entry).has(projectId)) &&
    // Review PRs' work without a task is other people's pull requests.
    (automation !== SAIL_REVIEW_PRS || resolved?.config?.otherPrs === true);
  const timeZone = services.settings.get().timeZone ?? null;
  return {
    automation,
    projectId,
    on,
    machineId,
    machineName: machineId ? services.fleet.get(machineId).name : null,
    any,
    ...(list ? { list: machineListText(list, services.fleet.list()) } : {}),
    ...(any
      ? {
          among: machinesFor(services, { list })
            .filter((m) => services.fleet.takesWork(m.id) !== "no" && !leftOut(services, m, { list }))
            .map((m) => m.id),
        }
      : {}),
    source,
    picked,
    wait,
    timeZone,
    nextAt: on ? nextAt(services, automation, now) : null,
  };
}

/** When a scheduled automation is next due, by the board's clock. Orchestrate says it itself (`orchestrateState`). */
function nextAt(services: Services, automation: string, now: Date): string | null {
  const id = customAutomationId(automation);
  const trigger: CustomTrigger | null = id ? services.customAutomations.get(id).trigger : null;
  if (trigger?.kind !== "schedule") return null;
  // The process runs in the board's time zone (services/timeZone.ts), so its local time is the board's.
  return nextScheduleSlot(trigger.schedule, now)?.toISOString() ?? null;
}

/** Every place work without a task runs on a cloud server: each automation that has some, in each project. */
export function sailPlaces(services: Services, fleet: WorkFleet, now = new Date()): SailPlace[] {
  const automations = [
    SAIL_ORCHESTRATE,
    SAIL_REVIEW_PRS,
    ...services.customAutomations.list().map((custom) => customAutomationKey(custom.id)),
  ];
  const slotsOf = slotsNow(services, fleet, now);
  return services.projects
    .list()
    .flatMap(({ id: projectId }) =>
      automations.map((automation) => sailPlace(services, fleet, { automation, projectId }, now, slotsOf)),
    );
}
