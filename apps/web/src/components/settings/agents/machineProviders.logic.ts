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
  /** The machines chosen for it, each of which needs the servers. */
  pinned: Array<{ machine: string; lists: UserMcp["lists"] }>;
  /** Some of it can go to any machine, or none is chosen: then one machine must have them, and `lists` is over all. */
  any: boolean;
  /** `lists` is over the machines a run may go to alone, so another may have the servers. */
  listed?: boolean;
}

/** The machines work goes to: those chosen for it (their ids), and whether some of it can go to any. */
export interface McpPlaces {
  machines: readonly string[];
  any: boolean;
  /** `any` within these alone: what a list allows (ADR 0053), without machines kept for picked tasks. */
  among?: readonly string[];
}

export const ANY_PLACE: McpPlaces = { machines: [], any: true };

/**
 * What each provider switched on has of `servers`, by the machines' reports. A run goes to one machine, so lists of
 * several are never added up (mcpListOver).
 */
export function userMcpOver(
  providers: ReadonlyArray<Pick<ProviderSetting, "id" | "enabled">>,
  reports: readonly MachineProviders[],
  servers: readonly string[],
  { machines, any, among }: McpPlaces,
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
  const chosen = reports.filter((m) => machines.includes(m.machine.id));
  const open = among ? reports.filter((m) => among.includes(m.machine.id)) : reports;
  return {
    servers,
    lists: listsOver(any ? open : chosen),
    pinned: chosen.map((m) => ({ machine: m.machine.name, lists: listsOver([m]) })),
    any,
    ...(among ? { listed: true } : {}),
  };
}

/** Where a scheduled automation's runs go, over the projects it is on in: anywhere while no machine is chosen. */
export function automationPlaces(places: readonly SailPlace[], automation: string): McpPlaces {
  // None go to a folder's machine the automation's list leaves out.
  const on = places.filter((p) => p.automation === automation && p.on && p.wait?.reason !== "left-out");
  // On Any machine, `machineId` is only today's pick.
  const machines = [...new Set(on.flatMap((place) => (place.machineId && !place.any ? [place.machineId] : [])))];
  const open = on.filter((place) => place.any);
  // One that doesn't say which makes it all of them.
  const among = open.length > 0 && open.every((place) => place.among) ? open.flatMap((place) => place.among!) : null;
  return {
    machines,
    any: machines.length === 0 || open.length > 0,
    ...(among ? { among: [...new Set(among)] } : {}),
  };
}
