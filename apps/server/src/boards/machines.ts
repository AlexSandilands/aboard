import { existsSync } from "node:fs";
import {
  MachineLocalBoard,
  type MachineBoardState,
  type PairedBoard,
  type SailLimits,
  type SailLimitsOverride,
} from "@repo/contracts";
import { z } from "zod";
import type { AppContext } from "../app.ts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { AppError } from "../errors.ts";
import { sharedFieldsOf, type ServerMachineRecord, type SharedMachineFields } from "../db/repos/serverMachines.ts";
import { createMachineConnections, type MachineConnections } from "../integrations/fleet/connections.ts";
import { readDescriptor } from "../integrations/fleetClient.ts";
import {
  createFleetSecrets,
  createMemoryFleetSecrets,
  fleetSecretsPath,
  type FleetSecrets,
} from "../integrations/fleetSecrets.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import type { ServerStore } from "./store.ts";

// The machines of a server with several boards (ADR 0038). A machine is the server's: one list in server.sqlite, one
// credential or token, one connection, and it works for every board. Each board keeps a row of its own with the same id
// in its `fleet` table, which its held tasks, its sync position and its runs point at, and which has what it last heard
// from the machine and the prefix it numbers its tasks there with. What is the server's is written by whichever board
// changed it, then copied to the others here.

/** Set once every board's machines are on the server's list. */
const TAKEN_IN_KEY = "machinesTakenIn";

/** A board that runs, as the list of machines needs it. */
export interface MachineBoard {
  id: string;
  ctx: AppContext;
}

export interface SharedMachines {
  /**
   * Who the server is to a machine: the board it first joined or paired with, whose id it keeps. `board` is who to be to
   * a machine that isn't on the list yet: the board it is joining or pairing with now.
   */
  identityFor(instanceId: string | null | undefined, board: PairedBoard): PairedBoard;
  /**
   * What goes in front of a board's calls to the machine: nothing for the board it knows the server by, which has the
   * store it always had there, and `/b/<board id>` for every other.
   */
  addressOn(instanceId: string, board: { id: string; instanceId: string }): string;
  secrets: FleetSecrets;
  connections: MachineConnections;
  /** A board wrote these machines (null: removed it): the list and every other board that runs follow. */
  changedOn(
    board: { id: string; instanceId: string },
    machines: ReadonlyArray<{ id: string; record: MachineRecord | null }>,
  ): void;
  /** A board that is about to run takes the list as it is now. */
  follow(board: MachineBoard): void;
  /**
   * The board `boardId` puts the install of `freshId` in the place of `oldId` with `run`. Refused (CONFLICT) while the
   * new install holds tasks or has runs going for another board; afterwards every other board settles what the old
   * install had of it, and the place answers to the server's id the new install joined with.
   */
  replace<T>(boardId: string, oldId: string, freshId: string, actor: string, run: () => T): T;
  /**
   * Puts the machines of every board that can be read on the list, once, and every board that runs follows it. Boards
   * open after that follow it as they open.
   */
  takeIn(boards: readonly MachineBoard[], firstBoard: MachineBoard | null): void;
  /** Whether the list is the machines' place yet. Before, a board keeps its own. */
  ready(): boolean;
  /**
   * Whether the machine takes new work from the board: every board, until it is switched off for one. With one board
   * running there is no switch to show, so it works for that one whatever was set while there were more.
   */
  worksFor(machineId: string, boardId: string): boolean;
  /** The boards that run, each with whether the machine works for it; null while there is one. */
  boardsOf(machineId: string): MachineBoardState[] | null;
  /** Switches the machine on or off for a board. Off, it finishes what it holds for it and takes nothing new. */
  setWorksFor(machineId: string, boardId: string, on: boolean): void;
  /**
   * The machine's Sail limits for every board together, and what the board set of them for itself; null when it isn't
   * on the list. `totals` is null while the machine has none of its own and the default board doesn't run: the board
   * then goes by its own engine's.
   */
  limitsOf(
    machineId: string,
    boardId: string,
  ): { totals: SailLimits | null; ownTotals: boolean; override: SailLimitsOverride | null } | null;
  /** Tells the machines what their boards go by now, when a board starts or stops running. */
  boardsChanged(): void;
  /** Sets the machine's limits for every board; null goes back to the default board's. */
  setTotals(machineId: string, limits: SailLimits | null): void;
  /** Sets what a board asks of the machine's limits for itself; null goes back to the machine's. */
  setOverride(machineId: string, boardId: string, limits: SailLimitsOverride | null): void;
  /** The board was deleted: every machine is told to remove its store of it, now if it can be reached. */
  boardDeleted(boardId: string): void;
  /** The boards on the machine's own computer as it last reported them, and when; null before any report. */
  localBoardsOf(machineId: string): { report: LocalBoardsReport; at: string } | null;
  /** Keeps what the machine reported of its boards; every board that runs shows it when it changed. */
  setLocalBoards(machineId: string, report: LocalBoardsReport, at: string): void;
}

/** What the server keeps of the boards on a machine's own computer (ADR 0038). */
export const LocalBoardsReport = z.object({
  boards: z.array(MachineLocalBoard),
  /** Whether their server ran when the machine said so. Not running, the boards are those it last reported. */
  running: z.boolean(),
});
export type LocalBoardsReport = z.infer<typeof LocalBoardsReport>;

export interface SharedMachinesDeps {
  store: ServerStore;
  /** The data dir; null keeps the tokens in memory. */
  homeDir: string | null;
  /** Each board's folder, for the tokens it kept before machines were the server's. */
  boardFolders: () => string[];
  /** The boards that run now. */
  running: () => MachineBoard[];
  /** The boards of a server that is moving away, which its machines stay connected through; none otherwise. */
  leaving?: () => MachineBoard[];
  /** The board a machine's credential was made on, if it runs. */
  boardOfDevice: (deviceId: string) => MachineBoard | null;
  /** What the board is called. */
  nameOf: (boardId: string) => string;
  /** Who a board is to a machine that joins it: its id, and its machine name with the board's after it. */
  identityOf: (board: MachineBoard) => PairedBoard;
  /** The default board's Sail limits, which a machine without its own goes by; null when it doesn't run. */
  defaultLimits: () => SailLimits | null;
  /** A Cortex: its machines ask it over their connections, and keep no copies of its tasks (ADR 0042). */
  asks?: boolean;
  log?: Logger;
}

const sameShared = (a: SharedMachineFields, b: SharedMachineFields): boolean =>
  JSON.stringify(sharedFieldsOf(a)) === JSON.stringify(sharedFieldsOf(b));

export function createSharedMachines(deps: SharedMachinesDeps): SharedMachines {
  const log = deps.log ?? console;
  const { store } = deps;
  const repo = store.machines;
  const secrets = deps.homeDir ? createFleetSecrets(fleetSecretsPath(deps.homeDir)) : createMemoryFleetSecrets();

  const identityFor = (instanceId: string | null | undefined, board: PairedBoard): PairedBoard => {
    const knownAs = instanceId ? repo.byInstance(instanceId)?.knownAs : undefined;
    if (!knownAs || knownAs === board.instanceId) return board;
    const known = deps.running().find((b) => b.ctx.instanceId === knownAs);
    // Its name changes nothing there but what it shows.
    return known ? deps.identityOf(known) : { instanceId: knownAs, name: board.name };
  };

  const anyBoard = (deviceId: string): MachineBoard => {
    const board = deps.boardOfDevice(deviceId) ?? deps.running()[0] ?? deps.leaving?.()[0];
    if (!board) throw new Error("No board here runs, so no machine can connect.");
    return board;
  };
  const connections = createMachineConnections({
    board: (device, descriptor) => identityFor(descriptor.instanceId, deps.identityOf(anyBoard(device.id))),
    active: (deviceId) => anyBoard(deviceId).ctx.services.devices.active(deviceId),
    readDescriptor,
    admit: (device, descriptor) => anyBoard(device.id).ctx.integrations.fleet.admit(device, descriptor),
    joined(device, descriptor) {
      const home = anyBoard(device.id);
      home.ctx.integrations.fleet.joined(device, descriptor);
      // The others use the connection from now on too.
      const id = repo.byInstance(descriptor.instanceId)?.id;
      if (!id) return;
      for (const board of deps.running()) {
        if (board.id !== home.id) board.ctx.integrations.fleet.machinesChanged(id);
      }
    },
    heartbeat(deviceId, load) {
      for (const { ctx } of deps.running()) ctx.integrations.fleet.heartbeat(deviceId, load);
    },
    ...(deps.asks
      ? {
          ask: async ({ device, instanceId }, boardId, method, params) => {
            // Null is the board the machine knows the server by: its first store's.
            const knownAs = repo.byInstance(instanceId)?.knownAs;
            const board =
              boardId === null
                ? (deps.running().find((b) => b.ctx.instanceId === knownAs) ?? anyBoard(device.id))
                : deps.running().find((b) => b.id === boardId);
            if (!board) throw new Error(`There is no board ${boardId} on this server that runs now`);
            const machine = board.ctx.services.fleet.byInstance(instanceId);
            if (!machine) throw new Error(`${deps.nameOf(board.id)} doesn't have ${device.name} as a machine`);
            return board.ctx.integrations.fleetSync.ask(machine.id, method, params);
          },
        }
      : {}),
    log,
  });

  /** Copies the list's machine into a board, which takes it up. */
  const mirrorInto = (board: MachineBoard, machine: ServerMachineRecord): void => {
    try {
      board.ctx.services.fleet.mirror(machine);
      board.ctx.integrations.fleet.machinesChanged(machine.id);
    } catch (error) {
      log.warn(`[fleet] board ${board.id} couldn't take up ${machine.name}: ${messageOf(error)}`);
    }
  };
  const dropFrom = (board: MachineBoard, id: string): void => {
    try {
      board.ctx.integrations.fleet.dropHere(id);
    } catch (error) {
      log.warn(`[fleet] board ${board.id} couldn't let go of machine ${id}: ${messageOf(error)}`);
    }
  };

  /** Puts a board's row on the list, or brings the list's in line with it; the list's record, or null when unchanged. */
  const put = (record: MachineRecord, knownAs: string): ServerMachineRecord | null => {
    const listed = repo.get(record.id);
    if (listed && sameShared(listed, record)) return null;
    const next: ServerMachineRecord = {
      ...sharedFieldsOf(record),
      prefix: listed?.prefix ?? record.prefix,
      knownAs: listed?.knownAs ?? knownAs,
    };
    store.write(() => repo.put(next));
    return next;
  };

  /** Every board sends the machine what its runs go by now, and shows it. */
  const limitsChanged = (machineId: string): void => {
    for (const board of deps.running()) {
      board.ctx.services.sail.touch();
      board.ctx.integrations.fleet.machinesChanged(machineId);
    }
  };

  // What a board set for itself of a machine (its switch, its own limits) is shown and kept only beside another board.
  const alone = (): boolean => deps.running().length < 2;
  // Unknown until the first change: a server that starts with several boards may be left with one.
  let wasAlone: boolean | null = null;

  const shared: SharedMachines = {
    identityFor,
    addressOn: (instanceId, board) => {
      const knownAs = repo.byInstance(instanceId)?.knownAs;
      return knownAs === undefined || knownAs === board.instanceId ? "" : `/b/${board.id}`;
    },
    secrets,
    connections,

    changedOn({ id: boardId, instanceId }, machines) {
      if (!shared.ready()) return;
      // Removals first: a row that is going may have the install another one now names (a replaced machine's).
      const ordered = [...machines].sort((a, b) => Number(a.record !== null) - Number(b.record !== null));
      for (const { id, record } of ordered) {
        if (record) {
          // A machine new to the list was told this board's id, as it joined or paired with it.
          const next = put(record, instanceId);
          if (!next) continue;
          for (const board of deps.running()) if (board.id !== boardId) mirrorInto(board, next);
        } else if (repo.get(id)) {
          store.write(() => repo.delete(id));
          for (const board of deps.running()) if (board.id !== boardId) dropFrom(board, id);
        }
      }
    },

    follow(board) {
      if (!shared.ready()) return;
      const listed = repo.all();
      const ids = new Set(listed.map((m) => m.id));
      // Removed while the board was archived or couldn't be opened. First, as one may have the install that a machine
      // on the list has now (one replaced meanwhile), which a board has only one row for.
      for (const machine of board.ctx.services.fleet.list()) if (!ids.has(machine.id)) dropFrom(board, machine.id);
      for (const machine of listed) mirrorInto(board, machine);
    },

    replace(boardId, oldId, freshId, actor, run) {
      const fresh = repo.get(freshId);
      // Done already, by the click before this one: nothing more to settle.
      if (!shared.ready() || !fresh) return run();
      const others = deps.running().filter((board) => board.id !== boardId);
      for (const { id, ctx } of others) {
        const { holds, sail } = ctx.services;
        const where = deps.nameOf(id);
        if (holds.forMachine(freshId).length > 0) {
          throw new AppError("CONFLICT", `${fresh.name} has tasks of the board ${where}. Take them back to it first.`);
        }
        if (sail.status().active.some((r) => r.machine?.id === freshId)) {
          throw new AppError(
            "CONFLICT",
            `${fresh.name} has a Sail run going for the board ${where}. Wait until it has finished.`,
          );
        }
      }
      const done = run();
      const place = repo.get(oldId);
      // The new install knows the server by the board it joined with, and is called as that one's.
      if (place && place.knownAs !== fresh.knownAs) store.write(() => repo.setKnownAs(oldId, fresh.knownAs));
      for (const { id, ctx } of others) {
        try {
          ctx.services.replacements.followed(oldId, actor);
          ctx.services.heldIntents.applyDue();
          ctx.integrations.fleet.machinesChanged(oldId);
        } catch (error) {
          log.warn(
            `[fleet] board ${id} couldn't settle what the old install of ${fresh.name} had: ${messageOf(error)}`,
          );
        }
      }
      return done;
    },

    takeIn(boards, firstBoard) {
      if (shared.ready()) return;
      const ordered = firstBoard ? [firstBoard, ...boards.filter((b) => b.id !== firstBoard.id)] : boards;
      store.write(() => {
        for (const board of ordered) {
          for (const machine of board.ctx.services.fleet.list()) {
            const listed = repo.byInstance(machine.instanceId);
            // The limits a board set for the machine become the machine's when it was that board's first, else that
            // board's own share of them.
            const limits = board.ctx.services.sail.machineLimits(machine.id);
            if (listed?.id === machine.id && limits.own) repo.setBoardLimits(listed.id, board.id, limits.limits);
            if (listed) {
              // A second board's row for a machine that works for the first: it can't have worked for this one.
              if (listed.id !== machine.id) {
                log.warn(`[fleet] ${machine.name} was on two boards; it stays the ${listed.name} of the first`);
              }
              continue;
            }
            const taken = new Set(repo.all().map((m) => m.name.toLowerCase()));
            let name = machine.name;
            for (let n = 2; taken.has(name.toLowerCase()); n++)
              name = `${machine.name.slice(0, 80 - ` ${n}`.length)} ${n}`;
            repo.put({ ...sharedFieldsOf(machine), name, prefix: machine.prefix, knownAs: board.ctx.instanceId });
            if (limits.own) repo.setSailLimits(machine.id, limits.limits);
          }
        }
        store.settings.set(TAKEN_IN_KEY, true);
      });
      // Each board kept the tokens of its own machines.
      for (const folder of deps.boardFolders()) {
        const path = fleetSecretsPath(folder);
        if (!deps.homeDir || folder === deps.homeDir || !existsSync(path)) continue;
        try {
          const theirs = createFleetSecrets(path);
          for (const machine of repo.all()) {
            const token = theirs.get(machine.instanceId);
            if (token && !secrets.get(machine.instanceId)) secrets.set(machine.instanceId, token);
          }
        } catch (error) {
          log.warn(`[fleet] couldn't read the machine tokens in ${folder}: ${messageOf(error)}`);
        }
      }
      const count = repo.all().length;
      if (count > 0) logInfo(log, "fleet", `${count} machine${count === 1 ? "" : "s"} now work for every board here`);
      for (const board of deps.running()) shared.follow(board);
    },

    ready: () => store.settings.get(TAKEN_IN_KEY) === true,

    worksFor: (machineId, boardId) => alone() || !repo.offBoards(machineId).has(boardId),

    boardsOf(machineId) {
      const boards = deps.running();
      if (boards.length < 2) return null;
      const off = repo.offBoards(machineId);
      return boards.map(({ id }) => ({
        id,
        name: deps.nameOf(id),
        on: !off.has(id),
        limits: repo.boardLimits(machineId, id),
      }));
    },

    limitsOf(machineId, boardId) {
      if (!repo.get(machineId)) return null;
      const own = repo.sailLimits(machineId);
      return {
        totals: own ?? deps.defaultLimits(),
        ownTotals: own !== null,
        // Kept for when the board has company again: alone, it shows only the machine's limits, and goes by them.
        override: alone() ? null : repo.boardLimits(machineId, boardId),
      };
    },
    boardsChanged() {
      const now = alone();
      if (now === wasAlone) return;
      wasAlone = now;
      for (const machine of repo.all()) limitsChanged(machine.id);
    },
    setTotals(machineId, limits) {
      if (!repo.get(machineId)) return;
      store.write(() => repo.setSailLimits(machineId, limits));
      limitsChanged(machineId);
    },
    setOverride(machineId, boardId, limits) {
      if (!repo.get(machineId)) return;
      store.write(() => repo.setBoardLimits(machineId, boardId, limits));
      limitsChanged(machineId);
    },

    localBoardsOf(machineId) {
      const saved = repo.boardsReport(machineId);
      const report = saved ? LocalBoardsReport.safeParse(saved.json) : null;
      return report?.success ? { report: report.data, at: saved!.at } : null;
    },
    setLocalBoards(machineId, report, at) {
      if (!repo.get(machineId)) return;
      const before = shared.localBoardsOf(machineId)?.report;
      store.write(() => repo.setBoardsReport(machineId, report, at));
      if (JSON.stringify(before) === JSON.stringify(report)) return;
      for (const board of deps.running()) board.ctx.integrations.fleet.machinesChanged(machineId);
    },

    boardDeleted(boardId) {
      store.write(() => repo.forgetBoard(boardId));
      const by = deps.running()[0];
      if (!by) return;
      for (const machine of repo.all()) {
        // One that can't be reached now keeps the store, which no board uses any more.
        by.ctx.integrations.fleet
          .dropStore(machine.id, boardId)
          .catch((error: unknown) => log.warn(`[fleet] ${machine.name}: ${messageOf(error)}`));
      }
    },

    setWorksFor(machineId, boardId, on) {
      if (!repo.get(machineId)) return;
      if (shared.worksFor(machineId, boardId) === on) return;
      store.write(() => repo.setOff(machineId, boardId, on ? null : new Date().toISOString()));
      for (const board of deps.running()) board.ctx.integrations.fleet.machinesChanged(machineId);
    },
  };
  return shared;
}
