import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  alwaysOnFrom,
  lastDays,
  listAllowsNone,
  MachinePrefix,
  MachineRoute as MachineRouteSchema,
  suggestMachinePrefix,
  MachineCliPaths,
  MachineProviderReport,
  ProviderReportPart,
  resolveRunOn,
  type MachineKind,
  type MachineLogin,
  type MachineRoute,
  type ProviderId,
  type TakesWork,
  type UpdateMachineInput,
} from "@repo/contracts";
import { z } from "zod";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import { sharedFieldsOf, type MachineSettings, type ServerMachineRecord } from "../../db/repos/serverMachines.ts";
import { AppError, notFound } from "../../errors.ts";
import { recordJoined } from "../access/boardAccess.ts";
import { approveThroughMachines } from "../approvals.ts";
import type { Core } from "../core.ts";
import { assembleSummaries, listTasks } from "../summaries.ts";

// The machines a board is connected to, as stored (docs/features/fleet.md#connecting-a-machine): who each
// is, its prefix and its routes. Reaching them is fleet/cortex; this is only what is remembered.

/** What a machine said of itself when it last answered. */
export interface MachineObservation {
  version: string;
  protocolVersion: number;
  platform?: string | null;
  logins?: MachineLogin[] | null;
  timeZone?: string | null;
  kind?: MachineKind | null;
}

export interface FleetService {
  list(): MachineRecord[];
  /** Throws NOT_FOUND. */
  get(id: string): MachineRecord;
  /** Null for one the board doesn't have. */
  find(id: string): MachineRecord | null;
  byInstance(instanceId: string): MachineRecord | null;
  /** The machine that connects with this credential, or null. Its `lastSeenAt` may be old. */
  byDevice(deviceId: string): MachineRecord | null;
  /**
   * Records a machine the board has just paired with. The prefix is the one asked for, or one suggested from the
   * name. Throws CONFLICT when the machine is already connected or the prefix is another machine's.
   */
  add(input: { instanceId: string; name: string; prefix?: string | undefined; routes: MachineRoute[] }): MachineRecord;
  /**
   * Renames or re-prefixes, or (for the board itself, as a machine connects with a new credential) re-routes. Throws
   * CONFLICT for a prefix in use, or one that can no longer change.
   */
  update(id: string, input: UpdateMachineInput & { routes?: MachineRoute[] }): MachineRecord;
  /**
   * Forgets the machine. Throws NOT_FOUND. On its own this only cascades the machine's `task_holds`, logging nothing: the
   * caller, `integrations.fleet.remove`, releases each held task by force first, which logs `released`.
   */
  remove(id: string): void;
  /** Keeps what the machine said of itself, stamped with now. A machine removed meanwhile is ignored. */
  observe(id: string, seen: MachineObservation): MachineRecord | null;
  /** Stamps the machine as heard from now. One removed meanwhile is ignored. */
  seen(id: string): void;
  /**
   * Adds `watchedMs` the board watched its machines, ending at `at`, to each machine's day, with the part each was
   * online (contact.ts). Machines removed meanwhile are ignored.
   */
  noteUptime(online: ReadonlyMap<string, number>, watchedMs: number, at: Date): void;
  /** Whether the machine is always on rather than often offline, by its last three days (ADR 0039). */
  alwaysOn(id: string, at: Date): boolean;
  /** Fixes the prefix for good: a task now carries it. */
  fixPrefix(id: string): MachineRecord;
  /** `name`, or with a number after it when a machine has it: "engine 2". */
  freeName(name: string): string;
  /** A prefix no machine has, from `name`. */
  suggestPrefix(name: string): string;
  /**
   * Takes up a machine of the server's list (boards/boardMachines.ts, ADR 0038): what is the server's goes over this board's
   * row, which keeps what it heard and its own prefix. One new here gets the list's prefix if no machine has it here.
   */
  mirror(machine: ServerMachineRecord): MachineRecord;
  /** What the machine last said of its agent CLIs, part by part (machine_reports); empty before it said anything. */
  report(id: string): MachineProviderReport;
  /** Keeps each part of a report it just gave, over what it said before. A machine removed meanwhile is ignored. */
  storeReport(id: string, report: MachineProviderReport): void;
  /** The CLI paths set for the machine from this board; null while none was set, and it keeps its own. */
  cliPaths(id: string): MachineCliPaths | null;
  /** Sets where one provider's CLI is on the machine; null runs it from PATH there. Throws NOT_FOUND. */
  setCliPath(id: string, provider: ProviderId, path: string | null): MachineCliPaths;
  /** Share session history: whether the transcripts of the sessions that ran on the machine may be read from here. */
  sharesSessions(id: string): boolean;
  /** Takes new work: what Cortex sends the machine that is new, for any board. */
  takesWork(id: string): TakesWork;
  /** Whether it starts nothing new now, as its server waits for its work to end to restart (ADRs 0057, 0058). */
  heldForUpdate(id: string): boolean;
  /** Its colour, as a hue, for every board; null for one that isn't on the server's list. */
  color(id: string): number | null;
}

const SWITCH_LABELS: Record<keyof MachineSettings | "color", string> = {
  color: "its colour",
  shareSessions: "Share session history",
  takesWork: "Takes new work",
};

/** Why one of a machine's switches, or its colour, can't change: the server's list doesn't have the machine (`settable`). */
export const notListed = (key: keyof MachineSettings | "color"): string =>
  `This machine isn't on the server's list of machines, so ${SWITCH_LABELS[key]} can't be changed for it`;

/** Where a machine's switches and its colour are kept: the server's list of machines, as they are the machine's for every board. */
export interface MachineSwitches {
  get<K extends keyof MachineSettings>(machineId: string, key: K): MachineSettings[K];
  /** Throws CONFLICT when the machine can't be switched (`settable`). */
  set<K extends keyof MachineSettings>(machineId: string, key: K, value: MachineSettings[K]): void;
  /** Whether `set` will take the machine once its row is written, so an update can refuse before it writes anything. */
  settable(machineId: string): boolean;
  /** Whether it is held for a restart of its server. Unset with no server around the board, which knows of none. */
  heldForUpdate?(machineId: string): boolean;
  color(machineId: string): number | null;
  /** Throws CONFLICT as `set` does. */
  setColor(machineId: string, hue: number): void;
}

/** A board with no server around it (a test of one board) keeps them in memory. */
function switchesInMemory(): MachineSwitches {
  const kept = new Map<string, MachineSettings>();
  const colors = new Map<string, number>();
  const of = (machineId: string): MachineSettings => kept.get(machineId) ?? { shareSessions: true, takesWork: "yes" };
  return {
    get: (machineId, key) => of(machineId)[key],
    settable: () => true,
    set(machineId, key, value) {
      kept.set(machineId, { ...of(machineId), [key]: value });
    },
    color: (machineId) => colors.get(machineId) ?? null,
    setColor: (machineId, hue) => void colors.set(machineId, hue),
  };
}

/**
 * Tells the server's list of machines (boards/boardMachines.ts) of every machine this board wrote, once the write has
 * committed: whichever service wrote it, and also a row it only stamped, which the list sees is unchanged.
 */
export function shareMachineChanges(
  core: Pick<Core, "repos" | "afterCommit">,
  changedOn: (machines: Array<{ id: string; record: MachineRecord | null }>) => void,
): void {
  const repo = core.repos.fleet;
  const touched = new Set<string>();
  const insert = repo.insert.bind(repo);
  const update = repo.update.bind(repo);
  const remove = repo.delete.bind(repo);
  repo.insert = (machine) => {
    insert(machine);
    touched.add(machine.id);
  };
  repo.update = (machine) => {
    update(machine);
    touched.add(machine.id);
  };
  repo.delete = (id) => {
    touched.add(id);
    return remove(id);
  };
  core.afterCommit(() => {
    if (touched.size === 0) return;
    // Rows of a write that rolled back are read as they are, which the list finds unchanged.
    const ids = [...touched];
    touched.clear();
    changedOn(ids.map((id) => ({ id, record: repo.get(id) })));
  });
}

/** The credentials a machine's routes name. */
export const socketDevices = (routes: readonly MachineRoute[]): string[] =>
  routes.flatMap((route) => (route.kind === "socket" ? [route.deviceId] : []));

const parseStored = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

export function createFleetService(
  core: Pick<Core, "repos" | "now" | "write" | "bus" | "server">,
  switches: MachineSwitches = switchesInMemory(),
): FleetService {
  const repo = core.repos.fleet;

  const get = (id: string): MachineRecord => {
    const machine = repo.get(id);
    if (!machine) throw notFound("Machine", id);
    return machine;
  };
  /**
   * Stores a machine just heard from, as `next`. Mostly nothing of it is new but the time, twice a minute for each
   * machine, which no task's summary shows and no backup has.
   */
  const keepSeen = (before: MachineRecord, next: MachineRecord): MachineRecord => {
    const seen = { ...next, lastSeenAt: core.now().toISOString() };
    const store = () => repo.update(seen);
    if (isDeepStrictEqual(before, next)) core.repos.changes.quietly(store);
    else store();
    return seen;
  };
  /** Each machine by its credentials, for as long as nothing of the machines but when they were heard from changes. */
  let devices: { of: readonly MachineRecord[]; byId: ReadonlyMap<string, MachineRecord> } | null = null;
  const byDevice = (deviceId: string): MachineRecord | null => {
    const machines = repo.allButSeen();
    if (devices?.of === machines) return devices.byId.get(deviceId) ?? null;
    const byId = new Map<string, MachineRecord>();
    for (const machine of machines) {
      for (const id of socketDevices(machine.routes)) if (!byId.has(id)) byId.set(id, machine);
    }
    devices = { of: machines, byId };
    return byId.get(deviceId) ?? null;
  };
  const prefixes = (exceptId?: string) =>
    repo
      .all()
      .filter((m) => m.id !== exceptId)
      .map((m) => m.prefix);
  /** Nothing unreadable is stored: a route this version can't parse would cost the machine all of its routes. */
  const validRoutes = (routes: MachineRoute[]): MachineRoute[] => {
    const parsed = z.array(MachineRouteSchema).min(1).safeParse(routes);
    if (!parsed.success) throw new AppError("VALIDATION", "A machine needs at least one route, each a valid one");
    return parsed.data;
  };
  /**
   * After a machine is added: a planned task with no machine is in Needs attention only while there is a real choice to
   * make (none, or several; `summaries.ts`), so the first and second machines change it, and open pages hear so. A
   * later one changes it for a task whose list allowed none of the others (Any except these). Only published, after the write: the tasks themselves didn't change, so nothing that follows a task's change runs.
   */
  const publishWhenTheChoiceChanges = (addedId: string): void => {
    if (!core.repos.inCloud) return;
    const machines = repo.all().map((m) => m.id);
    const others = machines.filter((id) => id !== addedId);
    // Only the board's lanes: an archived project's tasks aren't on it (services/board.ts).
    const lanes = new Map(core.repos.projects.list(false).map((p) => [p.id, p.runOn]));
    const planned = listTasks(core.repos, { status: "planned" }).filter((t) => lanes.has(t.projectId));
    for (const { summary } of assembleSummaries(core.repos, planned).values()) {
      if (machines.length > 2) {
        const { runOn, epicRunOn } = summary;
        const { list } = resolveRunOn(runOn, lanes.get(summary.projectId), (id) => machines.includes(id), epicRunOn);
        if (list?.mode !== "except" || !listAllowsNone(list, others)) continue;
      }
      // Paired as every write's are: an open panel reads its task again on the second, its flags with it.
      core.bus.publish({ type: "task.upserted", task: summary });
      core.bus.publish({ type: "task.detail_changed", taskId: summary.id });
    }
  };
  const requireFreePrefix = (prefix: string, exceptId?: string): void => {
    const owner = repo.all().find((m) => m.id !== exceptId && m.prefix === prefix);
    if (owner) throw new AppError("CONFLICT", `The prefix ${prefix} is ${owner.name}'s. Pick another.`);
  };

  return {
    list: () => repo.all(),
    get,
    find: (id) => repo.get(id),
    byInstance: (instanceId) => repo.byInstance(instanceId),
    byDevice,

    add({ instanceId, name, prefix, routes }) {
      const added = core.write(() => {
        const known = repo.byInstance(instanceId);
        if (known) throw new AppError("CONFLICT", `That machine is already connected, as ${known.name}.`);
        const chosen = prefix === undefined ? suggestMachinePrefix(name, prefixes()) : MachinePrefix.parse(prefix);
        requireFreePrefix(chosen);
        const machine: MachineRecord = {
          id: randomUUID(),
          instanceId,
          name,
          prefix: chosen,
          prefixFixed: false,
          routes: validRoutes(routes),
          version: null,
          protocolVersion: null,
          platform: null,
          logins: null,
          lastSeenAt: null,
          disconnectedAt: null,
          note: null,
          timeZone: null,
          kind: null,
          replacedAt: null,
          createdAt: core.now().toISOString(),
        };
        repo.insert(machine);
        return machine;
      });
      recordJoined(core, instanceId);
      publishWhenTheChoiceChanges(added.id);
      return added;
    },

    update(id, input) {
      // Refused before the write, so a rename sent with it isn't saved under an error.
      const switched = (["shareSessions", "takesWork", "color"] as const).find((key) => input[key] !== undefined);
      if (switched && !switches.settable(id)) throw new AppError("CONFLICT", notListed(switched));
      const updated = core.write(() => {
        const machine = get(id);
        if (input.prefix !== undefined && input.prefix !== machine.prefix) {
          if (machine.prefixFixed) {
            throw new AppError(
              "CONFLICT",
              `Tasks are numbered with ${machine.name}'s prefix ${machine.prefix}, so it can't change any more.`,
            );
          }
          requireFreePrefix(input.prefix, id);
        }
        const next: MachineRecord = {
          ...machine,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
          ...(input.routes !== undefined ? { routes: validRoutes(input.routes) } : {}),
        };
        repo.update(next);
        return next;
      });
      // After the row's write, which puts a machine new to the server's list on it.
      if (input.shareSessions !== undefined) switches.set(id, "shareSessions", input.shareSessions);
      if (input.takesWork !== undefined) switches.set(id, "takesWork", input.takesWork);
      if (input.color !== undefined) switches.setColor(id, input.color);
      return updated;
    },

    sharesSessions: (id) => switches.get(id, "shareSessions"),
    takesWork: (id) => switches.get(id, "takesWork"),
    heldForUpdate: (id) => switches.heldForUpdate?.(id) ?? false,
    color: (id) => switches.color(id),

    remove(id) {
      core.write((fx) => {
        // Tasks taken back from it while it was away stop waiting for it to let go: it never will now.
        const lost = core.repos.holds.lostBy(id);
        if (approveThroughMachines(core.repos, () => repo.delete(id)) === 0) throw notFound("Machine", id);
        for (const taskId of lost) fx.task(taskId);
        // Those set to run on it have no machine now, which their cards say.
        if (core.repos.inCloud) for (const task of core.repos.tasks.list({ status: "planned" })) fx.task(task.id);
      });
    },

    observe(id, seen) {
      return core.write(() => {
        const machine = repo.get(id);
        if (!machine) return null;
        const next: MachineRecord = {
          ...machine,
          version: seen.version,
          protocolVersion: seen.protocolVersion,
          // Kept from the last full answer when this one (a descriptor alone) doesn't carry them.
          platform: seen.platform ?? machine.platform,
          logins: seen.logins ?? machine.logins,
          timeZone: seen.timeZone ?? machine.timeZone,
          kind: seen.kind ?? machine.kind,
        };
        return keepSeen(machine, next);
      });
    },

    noteUptime(online, watchedMs, at) {
      const day = at.toISOString().slice(0, 10);
      const store = () => {
        for (const machine of repo.all()) {
          core.repos.machineUptime.add(machine.id, day, Math.min(watchedMs, online.get(machine.id) ?? 0), watchedMs);
        }
        // A week is more than the pick reads.
        core.repos.machineUptime.prune(lastDays(day, 7).at(-1)!);
      };
      core.write(() => core.repos.changes.quietly(store));
    },

    alwaysOn(id, at) {
      const today = at.toISOString().slice(0, 10);
      return alwaysOnFrom(core.repos.machineUptime.since(id, lastDays(today, 3).at(-1)!), today);
    },

    seen(id) {
      core.write(() => {
        const machine = repo.get(id);
        if (machine) keepSeen(machine, machine);
      });
    },

    fixPrefix(id) {
      return core.write(() => {
        const machine = get(id);
        if (machine.prefixFixed) return machine;
        const next = { ...machine, prefixFixed: true };
        repo.update(next);
        return next;
      });
    },

    freeName(name) {
      const taken = new Set(repo.all().map((m) => m.name.toLowerCase()));
      let free = name;
      // Short enough with its number to be a credential's name too.
      for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name.slice(0, 80 - ` ${n}`.length)} ${n}`;
      return free;
    },

    suggestPrefix: (name) => suggestMachinePrefix(name, prefixes()),

    report(id) {
      const out: Record<string, unknown> = {};
      for (const { part, json } of repo.reports(id)) {
        const name = ProviderReportPart.safeParse(part);
        if (!name.success) continue;
        // One a later version shaped differently is left out, as if never read.
        const read = MachineProviderReport.shape[name.data].safeParse(parseStored(json));
        if (read.success && read.data) out[name.data] = read.data;
      }
      return out;
    },

    storeReport(id, report) {
      core.write(() => {
        if (!repo.get(id)) return;
        for (const part of ProviderReportPart.options) {
          const read = report[part];
          if (read) repo.putReport(id, part, JSON.stringify(read), read.readAt);
        }
      });
    },

    cliPaths(id) {
      const stored = repo.cliPaths(id);
      return stored === null ? null : (MachineCliPaths.safeParse(stored).data ?? {});
    },

    setCliPath(id, provider, path) {
      return core.write(() => {
        get(id);
        const stored = repo.cliPaths(id);
        // A cleared path stays as null, so the machine stops using a path of its own for it too; a provider never set
        // from here is left out, and keeps what the machine has.
        const paths: MachineCliPaths = { ...MachineCliPaths.safeParse(stored).data, [provider]: path || null };
        repo.setCliPaths(id, paths);
        return paths;
      });
    },

    mirror(listed) {
      const { prefix } = listed;
      const shared = sharedFieldsOf(listed);
      let added = false;
      const mirrored = core.write(() => {
        const here = repo.get(shared.id);
        if (here) {
          const next: MachineRecord = { ...here, ...shared };
          if (JSON.stringify(next) !== JSON.stringify(here)) repo.update(next);
          return next;
        }
        const machine: MachineRecord = {
          ...shared,
          prefix: prefixes().includes(prefix) ? suggestMachinePrefix(shared.name, prefixes()) : prefix,
          prefixFixed: false,
          version: null,
          protocolVersion: null,
          platform: null,
          logins: null,
          lastSeenAt: null,
          disconnectedAt: null,
          timeZone: null,
          kind: null,
        };
        approveThroughMachines(core.repos, () => repo.insert(machine));
        added = true;
        return machine;
      });
      if (added) publishWhenTheChoiceChanges(mirrored.id);
      return mirrored;
    },
  };
}
