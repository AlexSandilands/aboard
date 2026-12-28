import { type MachineProviders, PARTS_ON_CONNECT, type ProviderId, type Machine } from "@repo/contracts";
import {
  useBoardAccess,
  useCheckMachineReadiness,
  useFleet,
  useMachineProviders,
  useRescanMachineProviders,
} from "~/state/fleet";
import { useThisComputerInstanceId } from "../fleet/thisComputer";
import { orderFleet } from "./machineProviders.logic";
import { type Standing, standing } from "./providersPage.logic";

export interface Standings {
  /** This computer first. */
  machines: Machine[];
  /** The install id of the computer the app runs on; null in a browser. */
  here: string | null;
  of: (id: ProviderId) => Standing[];
  reports: MachineProviders[] | undefined;
  /** Whether a machine runs a version that can't be asked to connect a provider. */
  needsUpdate: (machineId: string) => boolean;
  /** What to say in place of the machines while they aren't known; null once they are. */
  loading: string | null;
}

/** How each provider stands on each machine: what Settings › Providers and the setup guide show. */
export function useStandings(): Standings {
  const fleet = useFleet();
  const reports = useMachineProviders(PARTS_ON_CONNECT).data?.machines;
  const access = useBoardAccess().data;
  const here = useThisComputerInstanceId();
  const machines = orderFleet(fleet.data?.machines ?? [], here);
  return {
    machines,
    here,
    reports,
    of: (id) =>
      machines.map((m) =>
        standing(
          id,
          m,
          reports?.find((r) => r.machine.id === m.id),
          access?.find((a) => a.machineId === m.id),
        ),
      ),
    needsUpdate: (machineId) => access?.find((a) => a.machineId === machineId)?.needsUpdate ?? false,
    loading: fleet.isPending ? "Asking the machines…" : (fleet.error?.message ?? null),
  };
}

/** Asks every connected machine again what it has, and whether it is signed in. */
export function useLookAgain(machines: readonly Machine[]) {
  const rescan = useRescanMachineProviders();
  const check = useCheckMachineReadiness();
  const connected = machines.filter((m) => m.connection === "connected").map((m) => m.id);
  return {
    busy: rescan.isPending || check.isPending,
    possible: connected.length > 0,
    look: () => {
      rescan.mutate({});
      for (const id of connected) check.mutate(id);
    },
  };
}
