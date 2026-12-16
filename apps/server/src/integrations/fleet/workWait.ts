import {
  ANY_MACHINE,
  ANY_MACHINE_IS_FOR_TASKS,
  CHOOSE_A_MACHINE,
  MACHINE_REMOVED,
  NO_REPOSITORY,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  clockIn,
  customAutomationId,
  customAutomationKey,
  fromClockIn,
  nextScheduleSlot,
  type CustomTrigger,
  type SailPlace,
  type SailWork,
  type WorkWait,
} from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";

// Why a cloud server's work without a task doesn't run now (ADR 0032): nobody chose a machine, the one it ran on hasn't
// let go of it, or the machine can't take it. Asked before anything is recorded, so what waits is no run and fails
// nothing.

/** What a command or a script can do without. */
const FOR_AGENTS: ReadonlySet<WorkWait["reason"]> = new Set(["signed-out", "t3", "no-provider"]);

type Reach = Pick<FleetIntegration, "waitFor" | "can">;

/** Why `machineId` can't take work in the project now, or null when it can. */
export function machineWorkWait(
  services: Services,
  fleet: Reach,
  machineId: string,
  projectId: string,
  needsAgent: boolean,
): WorkWait | null {
  const wait = fleet.waitFor(machineId, services.projects.get(projectId));
  if (wait && (needsAgent || !FOR_AGENTS.has(wait.reason))) return wait;
  // Until it has answered, what it can do isn't known: its connection is said to be the reason above.
  if (fleet.can(machineId, "projectWork") === false) {
    return { reason: "update", detail: "it needs an update first" };
  }
  return null;
}

/** Where an automation's work in a project runs, and why it doesn't now. */
export function sailPlace(
  services: Services,
  fleet: Reach,
  { automation, projectId }: SailWork,
  now = new Date(),
): SailPlace {
  const { machineId, machineName, source, picked } = services.workPlaces.placeOf(automation, projectId);
  const entry = services.sail.automations().find((a) => a.key === automation);
  const needsAgent = entry?.needsAgent ?? true;
  const owner = services.workPlaces.ownerOf(automation, projectId);
  const before = owner && owner !== machineId ? services.fleet.list().find((m) => m.id === owner) : undefined;
  const wait = ((): WorkWait | null => {
    const project = services.projects.get(projectId);
    // A folder on a machine is work there, as a repository is anywhere it is set up.
    if (project.repository === null && !project.onMachine) return { reason: "no-repository", detail: NO_REPOSITORY };
    if (!machineId && project.onMachine) return { reason: "no-machine", detail: MACHINE_REMOVED };
    if (!machineId) {
      // Any machine picks per task as it starts; work without a task stays on one machine (ADR 0032), so it isn't picked.
      const anyProject = services.projects.get(projectId).runOn === ANY_MACHINE;
      return { reason: "no-machine", detail: anyProject ? ANY_MACHINE_IS_FOR_TASKS : CHOOSE_A_MACHINE };
    }
    if (before) return { reason: "letting-go", detail: `Waiting for ${before.name} to let go of it` };
    return machineWorkWait(services, fleet, machineId, projectId, needsAgent);
  })();
  const timeZone = machineId ? services.fleet.get(machineId).timeZone : null;
  const resolved = entry ? services.sail.resolve(entry, projectId) : null;
  const on =
    entry !== undefined &&
    ((resolved?.enabled ?? false) || services.sail.projectsWithEpicOn(entry).has(projectId)) &&
    // Review PRs' work without a task is other people's pull requests.
    (automation !== SAIL_REVIEW_PRS || resolved?.config?.otherPrs === true);
  return {
    automation,
    projectId,
    on,
    machineId,
    machineName,
    source,
    picked,
    wait,
    timeZone,
    nextAt: on && timeZone ? nextAt(services, automation, timeZone, now) : null,
  };
}

/** When a scheduled automation is next due by a machine's clock. Orchestrate says it itself (`orchestrateState`). */
function nextAt(services: Services, automation: string, zone: string, now: Date): string | null {
  const id = customAutomationId(automation);
  const trigger: CustomTrigger | null = id ? services.customAutomations.get(id).trigger : null;
  if (trigger?.kind !== "schedule") return null;
  const slot = nextScheduleSlot(trigger.schedule, clockIn(zone, now));
  return slot && fromClockIn(zone, slot).toISOString();
}

/** Every place work without a task runs on a cloud server: each automation that has some, in each project. */
export function sailPlaces(services: Services, fleet: Reach, now = new Date()): SailPlace[] {
  const automations = [
    SAIL_ORCHESTRATE,
    SAIL_REVIEW_PRS,
    ...services.customAutomations.list().map((custom) => customAutomationKey(custom.id)),
  ];
  return services.projects
    .list()
    .flatMap(({ id: projectId }) =>
      automations.map((automation) => sailPlace(services, fleet, { automation, projectId }, now)),
    );
}
