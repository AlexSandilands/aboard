import { CHOOSE_A_MACHINE, type SailPlace, type SailWork, type WorkWait } from "@repo/contracts";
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
    return { reason: "update", detail: `${services.fleet.get(machineId).name} needs an update first` };
  }
  return null;
}

/** Where an automation's work in a project runs, and why it doesn't now. */
export function sailPlace(services: Services, fleet: Reach, { automation, projectId }: SailWork): SailPlace {
  const { machineId, machineName, source, picked } = services.workPlaces.placeOf(automation, projectId);
  const needsAgent = services.sail.automations().find((a) => a.key === automation)?.needsAgent ?? true;
  const owner = services.workPlaces.ownerOf(automation, projectId);
  const before = owner && owner !== machineId ? services.fleet.list().find((m) => m.id === owner) : undefined;
  const wait = ((): WorkWait | null => {
    if (!machineId) return { reason: "no-machine", detail: CHOOSE_A_MACHINE };
    if (before) return { reason: "letting-go", detail: `Waiting for ${before.name} to let go of it` };
    return machineWorkWait(services, fleet, machineId, projectId, needsAgent);
  })();
  return {
    automation,
    projectId,
    machineId,
    machineName,
    source,
    picked,
    wait,
    timeZone: machineId ? services.fleet.get(machineId).timeZone : null,
  };
}
