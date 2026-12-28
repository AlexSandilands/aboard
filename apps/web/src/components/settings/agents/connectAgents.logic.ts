// Connecting agent apps to the board, for Settings › Providers and the setup guide's Agents step: how each one stands over
// the machines, and what connecting it writes there, which is said before anything is written
// (docs/features/setup-guide.md, docs/features/mcp.md#board-access).
import {
  type Machine,
  type MachineProviders,
  OFFERED_PROVIDERS,
  type ProviderId,
  type ProviderSetting,
  PROVIDERS,
} from "@repo/contracts";
import { listWords } from "../fleet/fleet.logic";
import { patchProvider, withProvider } from "../providers.logic";
import { accessLine, type Line, type Standing, summary } from "./providersPage.logic";

/** The providers that are agent apps, each with an MCP config of its own: every one offered but T3 Code. */
export const AGENT_APPS: readonly ProviderId[] = OFFERED_PROVIDERS.filter((id) => PROVIDERS[id].writes !== null);

/**
 * How an agent app stands, over every machine:
 * - `absent`: every machine said it hasn't got it;
 * - `waiting`: no machine can say, or it is there and doesn't work;
 * - `found`: a machine has it, and it isn't connected (switched off, or it failed);
 * - `connecting`, `connected`: on one machine at least.
 */
export type AgentState = "absent" | "waiting" | "found" | "connecting" | "connected";

export interface Agent {
  id: ProviderId;
  state: AgentState;
  line: Line;
  /** What went wrong as it was connected, by machine; null when nothing did. */
  error: { machine: string; said: string } | null;
  /** The command that signs it in, on the first machine where it is signed out. */
  signIn: { machine: Machine; command: string } | null;
}

/** The machines that have the app itself. */
const having = (list: readonly Standing[]) => list.filter((s) => s.access !== null && s.access.state !== "absent");

export function agentOf(id: ProviderId, list: readonly Standing[], on: boolean): Agent {
  const there = having(list);
  const signedOut = there.find((s) => s.signIn !== null);
  const agent = {
    id,
    error: null,
    signIn: signedOut ? { machine: signedOut.machine, command: signedOut.signIn! } : null,
  };
  if (there.length === 0) {
    const absent = list.length > 0 && list.every((s) => s.line === "Not installed");
    // The machine that says something else is the one to hear: one more that hasn't got it doesn't settle it.
    const other = list.find((s) => s.line !== "Not installed");
    return {
      ...agent,
      state: absent ? "absent" : "waiting",
      line: absent ? { tone: "muted", text: "Not installed" } : summary(other ? [other] : []),
    };
  }
  if (!on) return { ...agent, state: "found", line: foundLine(list, there) };
  const inState = (state: string) => there.filter((s) => s.access!.state === state);
  if (inState("connecting").length > 0)
    return { ...agent, state: "connecting", line: accessLine({ state: "connecting" }) };
  const [failed] = inState("failed");
  const error = failed ? { machine: failed.machine.name, said: failed.access!.error ?? "" } : null;
  const connected = inState("connected").length;
  if (connected > 0) {
    const all = connected === there.length;
    return {
      ...agent,
      error,
      state: "connected",
      line: {
        tone: all ? "success" : "warning",
        text: all ? "Connected to the board" : `Connected on ${connected} of ${there.length} machines`,
      },
    };
  }
  return { ...agent, error, state: "found", line: failed ? accessLine({ state: "failed" }) : foundLine(list, there) };
}

/** An app that is there: signed in or not, with its version, or on how many of the machines. */
function foundLine(list: readonly Standing[], there: readonly Standing[]): Line {
  const [first] = there;
  if (list.length > 1) return { tone: "muted", text: `On ${listWords(there.map((s) => s.machine.name))}` };
  return {
    // Being there is no more than a start: green is for connected.
    tone: first!.tone === "success" ? "muted" : first!.tone,
    text: [first!.line, first!.version].filter(Boolean).join(" · "),
  };
}

/** Somewhere connecting writes, and where that is; `path` null when the machine hasn't said it is in the usual place. */
export interface Place {
  path: string | null;
}

/** What connecting an app writes on the machines that keep its files in the same places. */
export interface Added {
  id: ProviderId;
  machines: Machine[];
  /** Whether the app is on them; null where that isn't known. The skills go to a machine without it too. */
  has: boolean | null;
  /**
   * The board's address, in its MCP servers: where `has` is null, once the machine says that the app is there. Null where
   * the board is in them already, or it can't be put there now.
   */
  address: Place | null;
  /** The board's skills. Null where they are sent already, as to every app switched on. */
  skills: Place | null;
}

/** What a read of the machines came to, as TanStack Query says it. */
interface Read {
  data: unknown;
  error: { message: string } | null;
}

/**
 * Why it can't be said now what connecting would write, so that nothing may be connected; null when it can. It takes the
 * machines and what each has: one of them not there is not "no machine", and one read before a failure may be out of date.
 */
export function cantSay(fleet: Read, access: Read): { text: string; failed: boolean } | null {
  const error = fleet.error ?? access.error;
  if (error) return { text: error.message, failed: true };
  return fleet.data === undefined || access.data === undefined ? { text: "Asking the machines…", failed: false } : null;
}

/** Where a machine keeps the app's files, as it last said. */
function placesOn(
  id: ProviderId,
  report: MachineProviders | undefined,
): { config: string | null; skills: string | null } {
  const part = report?.report.providers;
  const movedTo = part?.ok ? part.value.providers.find((p) => p.id === id)?.movedTo : undefined;
  return movedTo === undefined ? { config: null, skills: null } : (movedTo ?? PROVIDERS[id].writes!);
}

const has = (s: Standing): boolean | null => {
  if (having([s]).length > 0) return true;
  return s.line === "Not installed" ? false : null;
};

/**
 * What connecting `id` writes, and on which machines. Its address goes only where the app is, but its skills go to every
 * machine, as Cortex sends each the same (`fleet/cortex/skillSyncs.ts`): one that is away gets them once it connects.
 */
export function added(
  id: ProviderId,
  list: readonly Standing[],
  on: boolean,
  opts: { reports: readonly MachineProviders[] | undefined; needsUpdate: (machineId: string) => boolean },
): Added[] {
  if (!AGENT_APPS.includes(id)) return [];
  const groups = new Map<string, Added>();
  for (const standing of list) {
    const { machine, access } = standing;
    const places = placesOn(
      id,
      opts.reports?.find((r) => r.machine.id === machine.id),
    );
    const there = has(standing);
    // Where it is on already, an app that isn't known of is no part of what is connected now.
    const wants = !opts.needsUpdate(machine.id) && (there === null ? !on : there && access!.state !== "connected");
    const one: Omit<Added, "machines"> = {
      id,
      has: there,
      address: wants ? { path: places.config } : null,
      skills: on ? null : { path: places.skills },
    };
    if (!one.address && !one.skills) continue;
    const key = JSON.stringify(one);
    const group = groups.get(key) ?? { ...one, machines: [] };
    group.machines.push(machine);
    groups.set(key, group);
  }
  // The machines it can be used on first.
  return [...groups.values()].toSorted((a, b) => Number(b.has === true) - Number(a.has === true));
}

/** What is said of a machine that gets the skills without having the app, or without it being known. */
export const lackingWords = ({ has: there }: Pick<Added, "has">): string =>
  there === true ? "" : there === false ? ", where it isn't installed" : ", where it may not be installed";

/** The machines as a sentence has them. The Cortex's own computer, and the one the app runs on, is "this computer". */
export function machineWords(machines: readonly Machine[], here: string | null): string {
  return listWords(machines.map((m) => (m.thisComputer || m.instanceId === here ? "this computer" : m.name)));
}

/** What connecting leaves alone, over everything `added` says. */
export function nothingElse(all: readonly Added[], here: string | null): string {
  const machines = [...new Map(all.flatMap((a) => a.machines).map((m) => [m.id, m])).values()];
  const where = machines.length === 1 ? machineWords(machines, here) : "those machines";
  return `Nothing else on ${where} changes.`;
}

/** The providers with those switched on. Cortex then connects each on every machine that has it. */
export const switchedOn = (current: readonly ProviderSetting[], ids: readonly ProviderId[]): ProviderSetting[] =>
  ids.reduce<ProviderSetting[]>(
    (list, id) => patchProvider(withProvider(list, id), id, { enabled: true }),
    [...current],
  );

/** Why a machine can't be asked to connect an app now; null when it can. */
export const cantAsk = (s: Standing, needsUpdate: (machineId: string) => boolean): string | null =>
  s.blocked ?? (needsUpdate(s.machine.id) ? `${s.machine.name} needs an update first` : null);

const wantsConnecting = (s: Standing) => s.access!.state === "failed" || s.access!.state === "not-connected";

/** Where an app that is switched on still has to be connected by hand: it failed there, or was taken out. */
export const toConnect = (list: readonly Standing[], needsUpdate: (machineId: string) => boolean): string[] =>
  having(list)
    .filter((s) => wantsConnecting(s) && cantAsk(s, needsUpdate) === null)
    .map((s) => s.machine.id);

/**
 * Why connecting an app that was found would do nothing now, on any machine that has it; null when it would do
 * something. The board may be in its config already, where switching it on is all there is to do.
 */
export function outOfReach(list: readonly Standing[], needsUpdate: (machineId: string) => boolean): string | null {
  const there = having(list);
  const reasons = there.filter(wantsConnecting).map((s) => cantAsk(s, needsUpdate));
  if (reasons.length < there.length || reasons.includes(null)) return null;
  return reasons[0] ?? null;
}
