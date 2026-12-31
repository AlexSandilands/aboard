import {
  ChooseBoardParams,
  FLEET_FENCES_PATH,
  FollowCommandParams,
  MachineCommandParams,
  type BoardsReply,
  type ChooseBoardReply,
  type FenceFloors,
  type MachineCommandReply,
  type OwnSailLimits,
  type PairedBoard,
  type SailLimits,
  type TakesWork,
} from "@repo/contracts";
import type { BoardAgents } from "../fleet/cortex/agentsAtWork.ts";
import type { AppContext } from "../app.ts";
import type { Commands } from "../commands/index.ts";
import type { CommandCaller } from "../commands/types.ts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { AppError } from "../errors.ts";
import { notListed, type MachineSwitches } from "../services/machines/fleet.ts";
import { sharedFieldsOf, type ServerMachineRecord, type SharedMachineFields } from "../db/repos/serverMachines.ts";
import { createMachineConnections, storedEpochs, type MachineConnections } from "../fleet/cortex/connections.ts";
import { readDescriptor } from "../fleet/cortex/fleetClient.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { boardNames, chooseBoardForMachine, hasSeveral } from "../mcp/boardRouting.ts";
import type { ServerStore } from "./store.ts";
import type { Boards } from "./types.ts";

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
  /** What each board that runs, other than `boardId`, has at work on each machine (Machine.agentsAtWork), by its id. */
  agents(boardId: string): Array<ReadonlyMap<string, BoardAgents>>;
  /**
   * The agents of `boardId` on a machine changed: the other boards' pages read the machines again. `runsOn` are the
   * machines a run of it started or ended on, which every board asks for their status, as each keeps its own.
   */
  agentsChanged(boardId: string, headlessOn: readonly string[]): void;
  /** Whether the list is the machines' place yet. Before, a board keeps its own. */
  ready(): boolean;
  /** Takes new work, for every board (ADR 0038). */
  takesWork(machineId: string): TakesWork;
  /**
   * Holds back whatever would start on the machine while Cortex waits to update itself (ADR 0057); null lets go of it, and
   * what waited goes. In memory only: after a restart nothing is held.
   */
  holdForUpdate(machineId: string | null): void;
  /**
   * The machine's Sail limits, for every board together; null when it isn't on the list. `set` are those set for it,
   * null for none; the rest are `defaults`, the default board's, null while that doesn't run: the board then goes by its
   * own engine's.
   */
  limitsOf(machineId: string): { set: OwnSailLimits | null; defaults: SailLimits | null } | null;
  /** Sets the limits that are the machine's own, for every board; null goes back to the default board's for all. */
  setTotals(machineId: string, limits: OwnSailLimits | null): void;
  /**
   * Before a board is deleted: every machine that can be reached removes its store of it. Throws CONFLICT, with the
   * machine's reason, when one refuses (work going on, a worktree with changes that aren't committed), and the board
   * stays. One that can't be reached keeps its store, which no board uses any more.
   */
  dropStores(boardId: string): Promise<void>;
  /**
   * What the owner sets for the machine, for every board. Changing one throws CONFLICT for a machine that isn't on the list;
   * `settable` says before a board writes its row whether it will be: it is on the list, or the list is in use, where
   * that write puts it on.
   */
  switches: MachineSwitches;
}

export interface SharedMachinesDeps {
  store: ServerStore;
  /** Whether the server sends its machines anything by itself. */
  pollers: boolean;
  /** The boards that run now. */
  running: () => MachineBoard[];
  /** Every board, whatever state it is in, for telling which one an agent's call is for. */
  boards: () => Boards;
  /** The boards of a server that is moving away, which its machines stay connected through; none otherwise. */
  leaving?: () => MachineBoard[];
  /** The board a machine's credential was made on, if it runs. */
  boardOfDevice: (deviceId: string) => MachineBoard | null;
  /** What the board is called. */
  nameOf: (boardId: string) => string;
  /** Who a board is to a machine that joins it: its id, and its machine name with the board's after it. */
  identityOf: (board: MachineBoard) => PairedBoard;
  /** Runs what an agent on a machine asks for (ADR 0061). */
  commands: () => Commands;
  /** The default board's Sail limits, which a machine without its own goes by; null when it doesn't run. */
  defaultLimits: () => SailLimits | null;
  /** A Cortex: its machines ask it over their connections, and keep no copies of its tasks (ADR 0042). */
  asks?: boolean;
  log?: Logger;
}

const sameShared = (a: SharedMachineFields, b: SharedMachineFields): boolean =>
  JSON.stringify(sharedFieldsOf(a)) === JSON.stringify(sharedFieldsOf(b));

/**
 * The board a machine's ask is for, among those that run: the one it names, or for null the board it knows the server
 * by; one that knows it by no board goes to the one its credential was made on, else any. Never an archived one, as the
 * connection's other uses may fall back to while the server moves away: an agent's call there would be refused, or read
 * a copy that no longer runs. "gone" when the board it knows the server by doesn't run while others do. Null when nothing
 * runs that it could be for.
 */
export function askedBoard<B extends MachineBoard>(
  running: readonly B[],
  { boardId, knownAs, own }: { boardId: string | null; knownAs: string | null; own: MachineBoard | null },
): B | "gone" | null {
  if (boardId !== null) return running.find((b) => b.id === boardId) ?? null;
  if (knownAs !== null) {
    const known = running.find((b) => b.ctx.instanceId === knownAs);
    if (known) return known;
    // While no board runs (the server moving away), it is said as that instead.
    return running.length > 0 ? "gone" : null;
  }
  return running.find((b) => b.id === own?.id) ?? running[0] ?? null;
}

const NONE_RUNS = "No board on this server runs now: it may be moving to another host. Ask again once it runs";

export function createSharedMachines(deps: SharedMachinesDeps): SharedMachines {
  const log = deps.log ?? console;
  const { store } = deps;
  const repo = store.machines;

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
  /**
   * Why the board a machine first joined doesn't run. One that couldn't be opened isn't known by its instance id, so
   * while there is one, it may be that one.
   */
  const goneAs = (knownAs: string | null): string => {
    const boards = deps.boards();
    if (boards.readable().some((b) => b.archived && b.ctx.instanceId === knownAs)) return "is archived";
    return boards.all().some((b) => b.state === "failed") ? "was deleted or couldn't be opened" : "was deleted";
  };

  /**
   * Which board a call an agent on the machine made is for (`chooseBoard`): asked of the server, as the board the
   * machine first joined may be gone (docs/features/fleet.md).
   */
  const chooseFor = (instanceId: string, name: string, params: ChooseBoardParams): ChooseBoardReply => {
    const running = deps.running();
    if (running.length === 0) throw new Error(NONE_RUNS);
    const machine = repo.byInstance(instanceId);
    if (!machine) throw new Error(`This server doesn't have ${name} as a machine`);
    // Only boards that run count: the machine keeps the store, and the folders, of one that is archived or deleted.
    const matched = running.filter((b) =>
      params.matched.some((id) => (id === null ? b.ctx.instanceId === machine.knownAs : b.id === id)),
    );
    const choice = chooseBoardForMachine(
      deps.boards(),
      machine.id,
      params,
      matched.map((b) => b.id),
    );
    if ("refused" in choice) return choice;
    const chosen = running.find((b) => b.id === choice.boardId);
    if (!chosen) throw new Error(`There is no board ${choice.boardId} on this server that runs now`);
    const { line } = choice;
    return {
      store: chosen.ctx.instanceId === machine.knownAs ? null : chosen.id,
      ...(line ? { line } : {}),
      ...(params.board?.trim() ? { byBoard: true } : {}),
    };
  };

  /** The boards an agent that connects through a machine is told of (`boards`), while there are several. */
  const boardsFor = (instanceId: string, name: string): BoardsReply => {
    if (!repo.byInstance(instanceId)) throw new Error(`This server doesn't have ${name} as a machine`);
    return { names: hasSeveral(deps.boards()) ? boardNames(deps.boards()) : null };
  };

  /** A command an agent there runs (ADR 0061). The commands choose its board themselves, as for any other caller. */
  const commandFor = async (
    deviceId: string,
    instanceId: string,
    method: "runCommand" | "followCommand",
    params: unknown,
  ): Promise<MachineCommandReply> => {
    const { services } = anyBoard(deviceId).ctx;
    const machine = services.fleet.byInstance(instanceId);
    if (!machine) throw new Error("This server doesn't have that machine any more");
    const callerNamed = (agent: string, claim?: string): CommandCaller => ({
      agent: true,
      name: `${agent} on ${machine.name}`.slice(0, 64),
      requester: services.machineTrust.requester(machine),
      deviceId,
      claim,
      losesClaims: !passesClaims.has(deviceId),
    });
    try {
      if (method === "followCommand") {
        const { id, waitS, claim } = FollowCommandParams.parse(params);
        return { reply: await deps.commands().look(id, callerNamed("agent", claim), waitS * 1000) };
      }
      const { agent, ...input } = MachineCommandParams.parse(params);
      return { reply: await deps.commands().run(input, callerNamed(agent)) };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { refused: { code: error.code, message: error.message } };
    }
  };

  /** The install behind each credential that has connected. */
  const installs = new Map<string, string>();
  /** The credentials of those whose runner, as it last connected, passes on a command's claim. */
  const passesClaims = new Set<string>();

  const connections = createMachineConnections({
    board: (device, descriptor) => identityFor(descriptor.instanceId, deps.identityOf(anyBoard(device.id))),
    active: (deviceId) => anyBoard(deviceId).ctx.services.devices.active(deviceId),
    readDescriptor,
    admit: (device, descriptor) => anyBoard(device.id).ctx.integrations.fleet.admit(device, descriptor),
    joined(device, descriptor) {
      const home = anyBoard(device.id);
      home.ctx.integrations.fleet.joined(device, descriptor);
      installs.set(device.id, descriptor.instanceId);
      if (descriptor.capabilities.includes("commandClaims")) passesClaims.add(device.id);
      else passesClaims.delete(device.id);
      // The others use the connection from now on too.
      const id = repo.byInstance(descriptor.instanceId)?.id;
      if (!id) return;
      for (const board of deps.running()) {
        if (board.id !== home.id) board.ctx.integrations.fleet.machinesChanged(id);
      }
    },
    heartbeat(deviceId, load, held) {
      for (const { ctx } of deps.running()) ctx.integrations.fleet.heartbeat(deviceId, load);
      const machine = repo.byInstance(installs.get(deviceId) ?? "");
      if (machine) holdMachine(machine.id, asking, held);
    },
    ...(deps.asks
      ? {
          ask: async ({ device, instanceId, connection, chosen }, boardId, method, params) => {
            if (method === "chooseBoard") return chooseFor(instanceId, device.name, ChooseBoardParams.parse(params));
            if (method === "boards") return boardsFor(instanceId, device.name);
            if (method === "runCommand" || method === "followCommand") {
              return commandFor(device.id, instanceId, method, params);
            }
            const running = deps.running();
            const knownAs = repo.byInstance(instanceId)?.knownAs ?? null;
            let board = askedBoard(running, { boardId, knownAs, own: deps.boardOfDevice(device.id) });
            if (board === "gone") {
              // The board it first joined has no tasks to find. Never another board's here: every task of that one would
              // look like one of two boards', its own store's and the first's.
              if (method === "findTask") return null;
              // A machine from before `chooseBoard` sends what names no board here. While one board runs, and none that
              // couldn't be opened may be the one meant, it is that one's. What was chosen for the board that is gone (it
              // went since) is for no other: a number names another task there.
              const why = goneAs(knownAs);
              const onlyOne =
                running.length === 1 &&
                !deps
                  .boards()
                  .all()
                  .some((b) => b.state === "failed");
              if (chosen || !onlyOne) {
                throw new Error(
                  `The board this machine first joined ${why}: name a task or a project of another board`,
                );
              }
              board = running[0]!;
            }
            if (!board) {
              // An archived or deleted board's store stays on the machine until it is told; it has no tasks to find. One
              // that couldn't be opened might, so it stays a refusal and a number is never guessed past it.
              const record = boardId === null ? undefined : deps.store.boards.get(boardId);
              if (boardId !== null && method === "findTask" && (!record || record.archivedAt !== null)) return null;
              throw new Error(
                boardId === null ? NONE_RUNS : `There is no board ${boardId} on this server that runs now`,
              );
            }
            const machine = board.ctx.services.fleet.byInstance(instanceId);
            if (!machine) throw new Error(`${deps.nameOf(board.id)} doesn't have ${device.name} as a machine`);
            return board.ctx.integrations.fleetSync.ask(machine.id, method, params, connection);
          },
          // Each board's losses, in that board's store on the machine (ADR 0048).
          revoke: async (_device, descriptor, send) => {
            for (const board of deps.running()) {
              const machine = board.ctx.services.fleet.byInstance(descriptor.instanceId);
              if (!machine) continue;
              const fences = board.ctx.integrations.fleetSync.owed(machine.id);
              if (fences.length === 0) continue;
              const knownAs = repo.byInstance(descriptor.instanceId)?.knownAs;
              const prefix = knownAs === undefined || knownAs === board.ctx.instanceId ? "" : `/b/${board.id}`;
              const path = `${prefix}${FLEET_FENCES_PATH}`;
              const res = await send(
                path,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ fences } satisfies FenceFloors),
                },
                30_000,
              );
              if (!res.ok) throw new Error(`${descriptor.name} answered ${res.status} to the losses it is owed`);
              // Kept there now: the stops among them are told.
              board.ctx.services.holds.kept(machine.id, fences);
            }
          },
        }
      : {}),
    nextEpoch: storedEpochs(store.settings, (run) => store.write(run)),
    log,
  });

  /** Copies the list's machine into a board, which takes it up. */
  const mirrorInto = (board: MachineBoard, machine: ServerMachineRecord): void => {
    try {
      const { fleet, holds } = board.ctx.services;
      const before = fleet.list().find((m) => m.id === machine.id);
      fleet.mirror(machine);
      // Replaced by a new install: the board's row is the last that says which one it was.
      if (before && before.instanceId !== machine.instanceId) holds.forgetInstall(before);
      board.ctx.integrations.fleet.machinesChanged(machine.id);
    } catch (error) {
      log.warn(`[fleet] board ${board.id} couldn't take up ${machine.name}: ${messageOf(error)}`);
    }
  };
  /**
   * A board lets go of a machine. `machines` are the list's as they are now: one with the same install has taken its
   * place (`replace`), so what names it on the board, a list of machines say, first names that one.
   */
  const dropFrom = (
    board: MachineBoard,
    id: string,
    machines: ReadonlyArray<Pick<MachineRecord, "id" | "instanceId">>,
  ): void => {
    try {
      const { fleet, replacements } = board.ctx.services;
      const instanceId = fleet.list().find((m) => m.id === id)?.instanceId;
      const inItsPlace = machines.find((m) => m.instanceId === instanceId && m.id !== id);
      if (inItsPlace) replacements.tookPlace(inItsPlace.id, id);
      board.ctx.integrations.fleet.dropHere(id);
    } catch (error) {
      log.warn(`[fleet] board ${board.id} couldn't let go of machine ${id}: ${messageOf(error)}`);
    }
  };

  /** Once a board has the machines the list has: with only one, its projects with no machine run there. */
  const placeProjects = (board: MachineBoard): void => {
    try {
      board.ctx.services.projects.followOnlyMachine();
    } catch (error) {
      log.warn(`[fleet] board ${board.id} couldn't put its projects on its only machine: ${messageOf(error)}`);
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

  /** The machine Cortex is in, while Cortex waits to update itself (ADR 0057). */
  const updating = new Set<string>();
  /** Those that said they want no new work (ADR 0058), as of their last heartbeat. */
  const asking = new Set<string>();
  const isHeld = (machineId: string) => updating.has(machineId) || asking.has(machineId);
  /** Holds back what would start on the machine, for the reason `why` stands for, or lets go of it. */
  const holdMachine = (machineId: string, why: Set<string>, on: boolean): void => {
    const before = isHeld(machineId);
    if (on) why.add(machineId);
    else why.delete(machineId);
    if (isHeld(machineId) === before) return;
    // Sail looks again too, for what waited.
    limitsChanged(machineId);
    if (!before || !deps.pollers) return;
    // What wasn't sent to it meanwhile, as when it connects.
    for (const { ctx } of deps.running()) {
      ctx.integrations.skillSyncs.connected(machineId);
      ctx.integrations.boardAccess.connected(machineId);
    }
  };

  const shared: SharedMachines = {
    identityFor,
    agents: (boardId) =>
      deps
        .running()
        .filter((b) => b.id !== boardId)
        .map((b) => b.ctx.integrations.fleet.agents()),
    agentsChanged(boardId, headlessOn) {
      for (const b of deps.running()) {
        if (b.id === boardId) continue;
        b.ctx.bus.publish({ type: "fleet.changed" });
        for (const id of headlessOn) void b.ctx.integrations.fleet.refresh(id);
      }
    },
    addressOn: (instanceId, board) => {
      const knownAs = repo.byInstance(instanceId)?.knownAs;
      return knownAs === undefined || knownAs === board.instanceId ? "" : `/b/${board.id}`;
    },
    connections,

    changedOn({ id: boardId, instanceId }, machines) {
      if (!shared.ready()) return;
      // Removals first: a row that is going may have the install another one now names (a replaced machine's).
      const ordered = [...machines].sort((a, b) => Number(a.record !== null) - Number(b.record !== null));
      // Counted here: mostly the row was only stamped, twice a minute for each machine, which reads no list.
      let added = 0;
      for (const { id, record } of ordered) {
        if (record) {
          // A machine new to the list was told this board's id, as it joined or paired with it.
          const isNew = repo.get(id) === null;
          const next = put(record, instanceId);
          if (!next) continue;
          if (isNew) added += 1;
          for (const board of deps.running()) if (board.id !== boardId) mirrorInto(board, next);
        } else if (repo.get(id)) {
          store.write(() => repo.delete(id));
          added -= 1;
          const now = machines.flatMap((m) => m.record ?? []);
          for (const board of deps.running()) if (board.id !== boardId) dropFrom(board, id, now);
        }
      }
      if (added !== 0) deps.running().forEach(placeProjects);
    },

    follow(board) {
      if (!shared.ready()) return;
      const listed = repo.all();
      const ids = new Set(listed.map((m) => m.id));
      // Removed while the board was archived or couldn't be opened. First, as one may have the install that a machine
      // on the list has now (one replaced meanwhile), which a board has only one row for.
      for (const machine of board.ctx.services.fleet.list())
        if (!ids.has(machine.id)) dropFrom(board, machine.id, listed);
      for (const machine of listed) mirrorInto(board, machine);
      placeProjects(board);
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
        if (sail.hasRunsOn(freshId)) {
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
            // The limits the first board to have it set for the machine become the machine's.
            const limits = board.ctx.services.sail.machineLimits(machine.id);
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
            if (limits.set) repo.setSailLimits(machine.id, limits.set);
          }
        }
        store.settings.set(TAKEN_IN_KEY, true);
      });
      const count = repo.all().length;
      if (count > 0) logInfo(log, "fleet", `${count} machine${count === 1 ? "" : "s"} now work for every board here`);
      for (const board of deps.running()) shared.follow(board);
    },

    ready: () => store.settings.get(TAKEN_IN_KEY) === true,

    takesWork: (machineId) => repo.setting(machineId, "takesWork"),
    holdForUpdate(machineId) {
      for (const id of updating) if (id !== machineId) holdMachine(id, updating, false);
      if (machineId) holdMachine(machineId, updating, true);
    },

    limitsOf(machineId) {
      if (!repo.get(machineId)) return null;
      return { set: repo.sailLimits(machineId), defaults: deps.defaultLimits() };
    },
    setTotals(machineId, limits) {
      if (!repo.get(machineId)) return;
      store.write(() => repo.setSailLimits(machineId, limits));
      limitsChanged(machineId);
    },

    async dropStores(boardId) {
      const by = deps.running()[0];
      if (!by) return;
      // One at a time, stopping at the first that refuses. Those before it have dropped a store that held nothing of
      // the board's that isn't on it, and make it again at the board's next call.
      for (const machine of repo.all()) {
        const outcome = await by.ctx.integrations.fleet.dropStore(machine.id, boardId);
        if (outcome === "unreachable")
          log.warn(`[fleet] ${machine.name} keeps its store of ${boardId}: it can't be reached`);
      }
    },

    switches: {
      get: (machineId, key) => repo.setting(machineId, key),
      heldForUpdate: isHeld,
      settable: (machineId) => shared.ready() || repo.get(machineId) !== null,
      set(machineId, key, value) {
        // Not on the list (a second board's row for a machine that works for the first): saying nothing would leave it
        // as it was while the setting answered as if it had changed.
        if (!repo.get(machineId)) throw new AppError("CONFLICT", notListed(key));
        if (repo.setting(machineId, key) === value) return;
        store.write(() => repo.set(machineId, key, value));
        for (const board of deps.running()) board.ctx.integrations.fleet.machinesChanged(machineId);
      },
      color: (machineId) => repo.color(machineId),
      setColor(machineId, hue) {
        if (!repo.get(machineId)) throw new AppError("CONFLICT", notListed("color"));
        if (repo.color(machineId) === hue) return;
        store.write(() => repo.setColor(machineId, hue));
        for (const board of deps.running()) board.ctx.integrations.fleet.machinesChanged(machineId);
      },
    },
  };
  return shared;
}
