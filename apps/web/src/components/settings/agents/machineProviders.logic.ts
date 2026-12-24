// The reports Cortex keeps of each machine's providers (`GET /api/fleet/providers`, docs/features/plan-limits.md).
import {
  type AgentHarness,
  type Machine,
  type MachineProviders,
  mcpListOver,
  OFFERED_HARNESSES,
  type ProviderSetting,
  type SailPlace,
  type UserMcp,
} from "@repo/contracts";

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

/** What providers have of the user's own MCP servers where a run goes, with each machine it is bound to on its own. */
export interface PlacedUserMcp extends UserMcp {
  /** The machines chosen for it, each of which needs the servers; empty when it can go to any. */
  pinned: Array<{ machine: string; lists: UserMcp["lists"] }>;
}

/**
 * What each provider switched on has of `servers`, by the machines' reports. A run goes to one machine, so lists of
 * several are never added up (mcpListOver). `machines`: the ids of the ones chosen for it; null for any.
 */
export function userMcpOver(
  providers: ReadonlyArray<Pick<ProviderSetting, "id" | "enabled">>,
  reports: readonly MachineProviders[],
  servers: readonly string[],
  machines: readonly string[] | null,
): PlacedUserMcp {
  const harnesses = OFFERED_HARNESSES.filter((id) => providers.some((p) => p.id === id && p.enabled));
  const listOn = ({ report }: MachineProviders, provider: AgentHarness): readonly string[] | null =>
    report.userMcp?.ok ? (report.userMcp.value[provider] ?? null) : null;
  const listsOver = (over: readonly MachineProviders[]): UserMcp["lists"] =>
    Object.fromEntries(
      harnesses.map((id) => [
        id,
        mcpListOver(
          over.map((m) => listOn(m, id)),
          servers,
        ),
      ]),
    );
  // One that has left, or hasn't been read yet, has said nothing.
  const chosen = machines ? reports.filter((m) => machines.includes(m.machine.id)) : reports;
  return {
    servers,
    lists: listsOver(chosen),
    pinned: machines ? chosen.map((m) => ({ machine: m.machine.name, lists: listsOver([m]) })) : [],
  };
}

/**
 * The machines a scheduled automation is bound to, over the projects it is on in; null when it can go to any of them,
 * or none is chosen yet.
 */
export function automationMachines(places: readonly SailPlace[], automation: string): string[] | null {
  const on = places.filter((place) => place.automation === automation && place.on);
  if (on.some((place) => place.any)) return null;
  const ids = [...new Set(on.flatMap((place) => (place.machineId ? [place.machineId] : [])))];
  return ids.length > 0 ? ids : null;
}
