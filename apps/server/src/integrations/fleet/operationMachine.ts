import {
  pickMachine,
  type MachineCapability,
  type MachinePick,
  type PickCandidate,
  type ProviderId,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";
import { machineWorkWait } from "./workWait.ts";

// Which machine Cortex sends a task-less operation to when nobody named one: a checklist proposal, a ticket import, a
// base-merge check, a skill read, a folder listing. The same rules as a run of work on Any machine (ADR 0039, ADR 0044:
// `workPickCandidates`), with the operation's own need on top: a capability the machine must have said it has, and for
// an operation in a project, a checkout of it there. A machine the caller prefers (the one that holds the task, the one
// the user picked) wins whenever it can take it.

export type OperationFleet = Pick<FleetIntegration, "waitFor" | "can" | "reading">;

export interface OperationNeed {
  /** The project the operation works in: the machine needs a checkout of it. Absent for a machine-wide one. */
  projectId?: string | null;
  /** The machine to use whenever it can take the operation now. */
  prefer?: string | null;
  /** What the machine must have said it can do; `tasklessJobs` always. */
  capability?: MachineCapability;
  /** It runs an agent there, so a machine where none is signed in can't take it. */
  agent?: boolean;
  /**
   * For a machine-wide one: the provider its agent runs with, which must be signed in there, rather than any of the
   * board's.
   */
  provider?: ProviderId;
}

/** Why `machineId` can't take the operation now, or null when it can. */
function operationWait(
  services: Services,
  fleet: OperationFleet,
  machineId: string,
  name: string,
  need: OperationNeed,
): { detail: string } | null {
  const wait = need.projectId
    ? machineWorkWait(services, fleet, machineId, need.projectId, need.agent ?? false)
    : fleet.waitFor(machineId, null, need.provider ? [need.provider] : undefined);
  if (wait) return wait;
  for (const capability of ["tasklessJobs", need.capability].filter(Boolean) as MachineCapability[]) {
    if (fleet.can(machineId, capability) === false) return { detail: `${name} needs an update first` };
  }
  return null;
}

/** Each machine as a candidate for the operation: what it can't do now, and its load. Only one slot each. */
export function operationCandidates(
  services: Services,
  fleet: OperationFleet,
  need: OperationNeed,
  now: Date,
): PickCandidate[] {
  return services.fleet.list().map(({ id, name }) => ({
    id,
    name,
    wait: operationWait(services, fleet, id, name, need),
    // Sent in the same step as picked: nothing to ask the go-ahead for.
    asksGoAhead: true,
    freeSlots: 1,
    load: fleet.reading(id),
    alwaysOn: services.fleet.alwaysOn(id, now),
  }));
}

/** The machine for the operation, with why, or why none can take it. */
export function pickForOperation(
  services: Services,
  fleet: OperationFleet,
  need: OperationNeed,
  now = new Date(),
): MachinePick {
  const candidates = operationCandidates(services, fleet, need, now);
  const preferred = need.prefer ? candidates.find((c) => c.id === need.prefer) : undefined;
  if (preferred && !preferred.wait) {
    return { machineId: preferred.id, name: preferred.name, reason: "the machine asked for", runnersUp: [] };
  }
  return pickMachine(candidates);
}

/** As pickForOperation, but throws CONFLICT, naming why, when no machine can take it. */
export function operationMachine(
  services: Services,
  fleet: OperationFleet,
  need: OperationNeed,
  now = new Date(),
): { machineId: string; name: string } {
  const pick = pickForOperation(services, fleet, need, now);
  if (pick.machineId === null) {
    throw new AppError("CONFLICT", `No machine can do this now: ${pick.reason}.`);
  }
  return { machineId: pick.machineId, name: pick.name };
}
