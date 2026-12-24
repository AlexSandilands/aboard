// What the Cortex page reads: the machines as the map and the list show them, one machine in full, and where Cortex runs.
import type { AppSettings, FleetResponse, Machine } from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { fleetQuery } from "~/state/fleet";
import { useHasRepositories, useLetInLocally } from "~/state/queries";
import { useThisComputerInstanceId } from "../fleet/thisComputer";
import { cortexHome, isThisComputer, machineView, type CortexHome, type MachineView } from "./machines.logic";

/**
 * The machines, as much of each as the map and the list show. The query keeps a machine nothing changed of the same
 * object, so with hundreds of them a report redraws the one it is about.
 */
export function useMachineViews(): { data: readonly MachineView[] | undefined; error: Error | null } {
  const hasProjects = useHasRepositories();
  const select = useCallback(
    (data: FleetResponse) => data.machines.map((m) => machineView(m, data.providersInUse, hasProjects)),
    [hasProjects],
  );
  const { data, error } = useQuery({ ...fleetQuery, select });
  return { data, error };
}

/** One machine in full; undefined when there is none with that id. */
export function useMachine(id: string): Machine | undefined {
  const select = useCallback((data: FleetResponse) => data.machines.find((m) => m.id === id) ?? null, [id]);
  return useQuery({ ...fleetQuery, select }).data ?? undefined;
}

/** What the page needs of the Fleet besides its machines. */
export type CortexServer = Pick<FleetResponse, "providersInUse" | "joinAddress" | "cortexOn">;
const serverOf = ({ providersInUse, joinAddress, cortexOn }: FleetResponse): CortexServer => ({
  providersInUse,
  joinAddress,
  cortexOn,
});
export const useCortexServer = () => useQuery({ ...fleetQuery, select: serverOf }).data;

const cortexsRunner = (data: FleetResponse) => data.machines.find((m) => m.thisComputer)?.instanceId ?? null;

/** Where Cortex runs, seen from this window. */
export function useCortexHome(): CortexHome {
  const on = useCortexServer()?.cortexOn;
  const local = useLetInLocally();
  const instanceId = useThisComputerInstanceId();
  const runner = useQuery({ ...fleetQuery, select: cortexsRunner }).data;
  const here = instanceId !== null && runner === instanceId ? true : local;
  return useMemo(() => cortexHome(on ?? "computer", here), [on, here]);
}

/** Whether `machine` is the computer this window is on. */
export function useIsThisComputer(machine: Machine): boolean {
  const local = useLetInLocally();
  const instanceId = useThisComputerInstanceId();
  return isThisComputer(machine, { local, instanceId });
}

export const anyProviderOn = (settings: AppSettings): boolean => settings.providers.some((p) => p.enabled);
