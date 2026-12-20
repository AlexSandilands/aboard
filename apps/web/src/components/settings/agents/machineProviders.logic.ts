// Settings › Agents › Providers on each machine: what each machine's card says of where it stands and of each provider
// there, from the reports Cortex keeps (`GET /api/fleet/providers`, docs/features/plan-limits.md).
import {
  PROVIDERS,
  reportReadAt,
  type MachineProviders,
  type ProviderId,
  type ProviderSetting,
  type ProviderStatus,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import type { StatusTone } from "../shell/settingsLayout";
import { providerDot, shownProviders } from "../providers.logic";

/** The machines in the order the cards show them: this computer first, then the Fleet's order. */
export function orderMachines(machines: readonly MachineProviders[], thisComputer: string | null): MachineProviders[] {
  const here = thisComputer ? machines.filter((m) => m.machine.instanceId === thisComputer) : [];
  return [...here, ...machines.filter((m) => !here.includes(m))];
}

/** What a card's header says of the machine. */
export interface MachineCardState {
  tone: StatusTone;
  /** The dot's label and the word beside the name. */
  label: string;
  /** The sentence under it: when it was read, since when it is offline, or why it didn't answer. */
  line: string;
  /** Rescan can't reach it: why, for the disabled button's title. Null when it can. */
  rescanBlocked: string | null;
  /** It answered nothing yet, and has nothing stored: the card says so instead of listing providers. */
  empty: boolean;
}

const ago = (at: string) => formatRelativeTimeLabel(at);

export function machineCardState(entry: MachineProviders): MachineCardState {
  const readAt = reportReadAt(entry.report);
  const last = readAt ? `Last report ${ago(readAt)}.` : "No report yet.";
  const empty = readAt === null;
  const { name } = entry.machine;
  switch (entry.state) {
    case "live":
      return {
        tone: "success",
        label: "Online",
        line: readAt ? `Read ${ago(readAt)}.` : last,
        rescanBlocked: null,
        empty,
      };
    case "offline":
      return {
        tone: "muted",
        label: "Offline",
        // The label already says Offline, so the line goes on from it.
        line: entry.lastSeenAt ? `Since ${ago(entry.lastSeenAt)}. ${last}` : last,
        rescanBlocked: `${name} isn't connected`,
        empty,
      };
    case "unanswered":
      return {
        tone: "warning",
        label: "Didn't answer",
        line: `${entry.error ?? `${name} didn't answer.`} ${last}`,
        rescanBlocked: null,
        empty,
      };
    case "needsUpdate":
      return {
        tone: "warning",
        label: "Needs an update",
        line: entry.error ?? `${name} runs a version that can't say what its agents are; update it first.`,
        rescanBlocked: `${name} needs an update first`,
        empty,
      };
  }
}

/** One provider on one machine, as its card lists it. */
export interface MachineProviderRow {
  id: ProviderId;
  label: string;
  /** What the machine found: null when its report has no providers part, or that part failed. */
  status: ProviderStatus | null;
  dot: { tone: StatusTone; label: string };
  /** The CLI path set for this machine from here; empty when it runs the name from PATH there, or wasn't set. */
  cliPath: string;
  /** A path was set (or cleared) for it from here; until then the machine keeps the one it has. */
  cliPathSet: boolean;
  /** The MCP servers the user set up in the CLI there; undefined when it wasn't read, null when it can't say. */
  ownMcp: string[] | null | undefined;
}

/**
 * The board's switched-on providers as one machine has them. The board decides which are on; each machine says what
 * it found, so a provider its report doesn't mention is still listed, without a status.
 */
export function machineProviderRows(
  entry: MachineProviders,
  providers: readonly Pick<ProviderSetting, "id" | "enabled">[],
): MachineProviderRow[] {
  const part = entry.report.providers;
  const found = part?.ok ? part.value.providers : null;
  const ownMcp = entry.report.userMcp?.ok ? entry.report.userMcp.value : null;
  return shownProviders(providers)
    .filter((p) => p.enabled)
    .map(({ id }) => {
      const status = found?.find((s) => s.id === id) ?? null;
      const harness = PROVIDERS[id].harness;
      return {
        id,
        label: PROVIDERS[id].label,
        status,
        dot: status
          ? providerDot(id, status, { enabled: true })
          : { tone: "muted", label: part && !part.ok ? "Couldn't read" : "Not read yet" },
        cliPath: entry.cliPaths[id] ?? "",
        cliPathSet: entry.cliPaths[id] !== undefined,
        ownMcp: harness && ownMcp ? ownMcp[harness] : undefined,
      };
    });
}

/** Why the providers part couldn't be read, when it couldn't. */
export function providersError(entry: MachineProviders): string | null {
  const part = entry.report.providers;
  return part && !part.ok ? part.error : null;
}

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
