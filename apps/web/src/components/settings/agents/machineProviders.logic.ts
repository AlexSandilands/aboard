// The reports Cortex keeps of each machine's providers (`GET /api/fleet/providers`, docs/features/plan-limits.md).
import type { Machine, MachineProviders } from "@repo/contracts";

const thisComputerFirst = <M>(machines: readonly M[], instanceOf: (m: M) => string, here: string | null): M[] => [
  ...machines.filter((m) => instanceOf(m) === here),
  ...machines.filter((m) => instanceOf(m) !== here),
];

/** The machines in the order Settings and Stats show them: this computer first, then the Fleet's order. */
export const orderMachines = (machines: readonly MachineProviders[], thisComputer: string | null) =>
  thisComputerFirst(machines, (m) => m.machine.instanceId, thisComputer);

/** The Fleet's machines, in the same order. */
export const orderFleet = (machines: readonly Machine[], thisComputer: string | null) =>
  thisComputerFirst(machines, (m) => m.instanceId, thisComputer);

/**
 * `cached` with each machine in `fresh` in its place: where it stands now, and each part it carries over the cached one,
 * so a rescan of some parts doesn't drop the others from a view that reads more.
 */
export function mergeMachineEntries(
  cached: readonly MachineProviders[],
  fresh: readonly MachineProviders[],
): MachineProviders[] {
  return cached.map((entry) => {
    const next = fresh.find((f) => f.machine.id === entry.machine.id);
    return next ? { ...next, report: { ...entry.report, ...next.report } } : entry;
  });
}
