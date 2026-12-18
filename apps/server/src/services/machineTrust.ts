import { trustRank, type CallerTrust, type MachineTrust, type Requester } from "@repo/contracts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { AppError } from "../errors.ts";
import type { ApprovalsService } from "./approvals.ts";
import type { DevicesService } from "./devices.ts";
import type { FleetService } from "./fleet.ts";

// How far the owner trusts each machine's agents (docs/features/cortex.md#machine-trust, ADR 0046). The level is on the
// machine's credential, never its name: revoking the credential, or joining again with a new one, starts over at `ask`.

/** What a machine's trust is read from: its credential now, and whether it is this computer's own runner. */
export interface TrustOfMachine {
  level: CallerTrust;
  /** The credential the level is on; null for a machine whose credential is gone. */
  deviceId: string | null;
  /** This computer's runner, inside the Cortex on it (ADR 0041). */
  thisComputer: boolean;
}

export interface MachineTrustService {
  of(machine: Pick<MachineRecord, "routes" | "instanceId">): TrustOfMachine;
  /** Who a call a machine passes on for one of its agents is: never the owner, and as far trusted as its credential. */
  requester(machine: Pick<MachineRecord, "id" | "name" | "routes" | "instanceId">): Requester;
  /**
   * Sets the trust of a machine's credential. Only the owner calls this (the route is theirs alone). A lower level
   * cancels the approvals the higher one gave, on every board, through `lowered`. Returns the level it had.
   */
  set(machineId: string, trust: MachineTrust): { before: MachineTrust; deviceId: string };
}

/** The credential a machine connects with now: the one its connection names (a new join replaces it). */
export const deviceOfMachine = (machine: Pick<MachineRecord, "routes">): string | null =>
  machine.routes.find((route) => route.kind === "socket")?.deviceId ?? null;

export function createMachineTrustService(deps: {
  devices: DevicesService;
  fleet: FleetService;
  /** The instance id of this computer's runner inside a Cortex, when it has one. */
  ownRunner: () => string | null;
  /**
   * The id of the credential this computer's runner connects with: the one Cortex joined it with in-process and wrote
   * to its data dir (localRunner.ts). Null when it has none.
   */
  ownRunnerDevice: () => string | null;
  /** Whether nobody signs in on this computer (`local`), where an agent here is the owner (ADR 0041). */
  localSignIn: boolean;
  approvals: () => ApprovalsService;
}): MachineTrustService {
  // By its credential as well as its instance id: the id is no secret (GET /api/fleet, the runner's descriptor), so a
  // machine that joins with a code and names it must not become this computer (M1).
  const isThisComputer = (machine: Pick<MachineRecord, "instanceId" | "routes">): boolean => {
    const own = deps.ownRunner();
    const device = deviceOfMachine(machine);
    return own !== null && machine.instanceId === own && device !== null && device === deps.ownRunnerDevice();
  };

  const of: MachineTrustService["of"] = (machine) => {
    const deviceId = deviceOfMachine(machine);
    const thisComputer = isThisComputer(machine);
    // Under `local` an agent on this computer is the owner when it calls Cortex itself: through the runner here too.
    if (thisComputer && deps.localSignIn) return { level: "self", deviceId, thisComputer };
    const level = deviceId === null ? null : deps.devices.trustOf(deviceId);
    return { level: level ?? "ask", deviceId: level === null ? null : deviceId, thisComputer };
  };

  return {
    of,

    requester(machine) {
      const { level, deviceId } = of(machine);
      return { kind: "runner", id: machine.id, name: machine.name, trust: { level, deviceId } };
    },

    set(machineId, trust) {
      const machine = deps.fleet.get(machineId);
      const now = of(machine);
      if (now.level === "self") {
        throw new AppError("VALIDATION", "This computer's runner is always trusted: it acts for you");
      }
      if (now.deviceId === null) {
        throw new AppError("CONFLICT", `${machine.name} has no credential to trust: join it again first`);
      }
      const before = now.level;
      deps.devices.setTrust(now.deviceId, trust);
      return { before, deviceId: now.deviceId };
    },
  };
}

/** Whether going from `before` to `after` takes back approvals: any step down. */
export const lowers = (before: CallerTrust, after: CallerTrust): boolean => trustRank(after) < trustRank(before);
