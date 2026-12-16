import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  boardBasePath,
  boardMachineName,
  isMoveOver,
  linkedAgents,
  limitsOf,
  linkMachineOf,
  machineNameFrom,
  movedRefusal,
  nextBoardColor,
  taskLabel,
  typedBoardName,
  type ListedBoard,
  type MoveDirection,
  type MoveKind,
  type MoveStage,
  type TaskLink,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import { hostedRunnerHome, type Config } from "../config.ts";
import { readInstanceId } from "../instance.ts";
import { createContext } from "../context.ts";
import { openDatabase, type Db } from "../db/database.ts";
import type { BoardRecord, DeletedBoard } from "../db/repos/boards.ts";
import { AppError, notFound } from "../errors.ts";
import type { HostedRunner } from "../hostedRunner.ts";
import { machinesOf } from "../http/routes/devices.ts";
import { CLOUD_MACHINE_NAME } from "../integrations/cloudBackup.ts";
import { defaultRunGit } from "../integrations/backup.ts";
import type { IntegrationOverrides } from "../integrations/index.ts";
import { newPriceList } from "../integrations/modelPrices.ts";
import { logInfo, messageOf } from "../integrations/util.ts";
import { withLogPrefix } from "../logging.ts";
import { agentsAtWork } from "../sail/automations/startPlanned.ts";
import { otherBoardsOn } from "./machineShare.ts";
import { removeWorktree, uncommittedWork, worktreesUnder } from "../sail/worktrees.ts";
import { moveRefusals, refusalText } from "../moves/checks.ts";
import { createComputerMoves } from "../moves/computerSide.ts";
import { createCortexMoves } from "../moves/cortexSide.ts";
import { createServerMoves, type ServerMoves } from "../serverMoves/index.ts";
import { applySwitch } from "../serverMoves/staged.ts";
import { createProjectMoves, type ProjectMoves } from "../projectMoves/index.ts";
import { partsDir, partsFolders, removeParts } from "../moves/parts.ts";
import { createAppSignInCodes, type AppSignInCodes } from "../services/appSignIn.ts";
import { createFailureLimit, type FailureLimit } from "../services/failureLimit.ts";
import { applyTimeZone, storedTimeZone } from "../services/timeZone.ts";
import { createBucketCopies } from "./bucketCopies.ts";
import { copySettings } from "./copySettings.ts";
import { boardConfig, boardFolder, removeBoardFiles } from "./folders.ts";
import { boardLabel } from "./label.ts";
import { createSharedMachines, type MachineBoard } from "./machines.ts";
import { createMirror, takeIn } from "./mirror.ts";
import { startArchived, startWork } from "./runtime.ts";
import { BOARD_DB_FILE, SERVER_DB_FILE } from "./onDisk.ts";
import { openServerStore, type ServerStore } from "./store.ts";
import type { ComputerMoves } from "../moves/computerSide.ts";
import { createMigration, type Migration } from "../moves/migration.ts";
import { createBoardBringing, type BoardBringing } from "../oldBoards/service.ts";
import type { CortexMoves } from "../moves/cortexSide.ts";
import type { Boards, BoardScope, ReadableBoard } from "./types.ts";
import { followZone } from "./zone.ts";

// The boards of one server (ADR 0033): which there are, and each one's runtime, which is its context, its app and what it
// does by itself. Only this module opens, starts and stops them.

type BoardContext = AppContext & { db: Db };
export type BoardFetch = (request: Request, env?: unknown) => Response | Promise<Response>;

interface Runtime {
  id: string;
  /** Null when it couldn't be opened; `error` then says why. */
  ctx: BoardContext | null;
  error: string | null;
  cause?: unknown;
  fetch: BoardFetch;
  /** Set while it runs: stops what it does by itself. */
  stop: (() => void) | null;
}

export interface BoardHostDeps {
  config: Config;
  overrides?: IntegrationOverrides | undefined;
  /** Builds a board's app. */
  app(ctx: BoardContext): BoardFetch;
  /** The app of an address whose board can't be read: what it answers says `why`. */
  closedApp(host: BoardHost, board: { id: string; why: string }): BoardFetch;
  /** The runner this server hosts, which every board shows and hands calls to. */
  hostedRunner?: () => HostedRunner | undefined;
  /** A Cortex's: the instance id of this computer's runner inside it (ADR 0041), when it has one. */
  ownRunner?: () => string | null;
}

export interface BoardHost extends Boards {
  store: ServerStore;
  config: Config;
  failedSignIns: FailureLimit;
  appSignIns: AppSignInCodes;
  /** The app of the board with this id; null for no such board. */
  fetchOf(id: string): BoardFetch | null;
  /** The board a machine's request is for when its address names none: by its credential. Null for any other. */
  boardOfCredential(token: string): string | null;
  /** The board that issued this join code; null when none did. */
  boardOfJoinCode(code: string): string | null;
  first(): BoardRecord | null;
  contexts: () => BoardContext[];
  /** A board's view of the server, also for one that isn't open. */
  scope(id: string): BoardScope;
  /** Gives every board the runner this server hosts, which is made after them. */
  withHostedRunner(): void;
  /** Starts every board's own work, once the server listens on its port. */
  start: () => void;
  close: () => void;
  /** What a move of a board to or from another server does to the boards here (ADR 0037). */
  moving: MovingBoards;
  /** The moves themselves: a computer's, which it drives, or a cloud server's, which answers. */
  moves: BoardMoves;
  /** Moves of a project from one board here to another (ADR 0040). */
  projectMoves: ProjectMoves;
  /** A Cortex's: moves of the whole server to or from another host (ADR 0043). */
  serverMoves: ServerMoves | null;
  /** A Cortex's: boards brought from the old board server's folder, and board files (#410). */
  bringing: BoardBringing | null;
}

export interface BoardMoves {
  computer: ComputerMoves | null;
  cortex: CortexMoves | null;
  /** A board server's migration of all its boards into a Cortex (#399), built on `computer`. */
  migration: Migration | null;
}

/** The boards' side of a move (ADR 0037): a board built apart until it is whole, and one archived to leave. */
export interface MovingBoards {
  /** A board that can be read, running or archived; null for one that can't. */
  contextOf(id: string): BoardContext | null;
  /** Where a board on the list keeps its images. */
  attachmentsDirOf(id: string): string;
  /** Where a board built for a move goes. It isn't on the list, and nothing reads it, until `listStaged`. */
  stage(): { id: string; dbPath: string; attachmentsDir: string; folder: string };
  /** Opens a staged board and closes it again, unlisted: throws what `listStaged` would, before anything is let go. */
  checkStaged(id: string): void;
  /**
   * Puts a staged board on the list and opens it, under a name no board has. Throws if it can't open, taking it off the
   * list again but keeping its files: once the other side let its board go, they are the only copy.
   */
  listStaged(id: string, board: { name: string; color: number }): Promise<ListedBoard>;
  /** Removes the files of a staged board, unless it is on the list. */
  dropStaged(id: string): void;
  /**
   * Archives a board to leave this server, even the last one that runs, marked as moving to `to`. Throws CONFLICT,
   * naming what is in the way, while anything is at work for it or a machine holds one of its tasks.
   */
  leave(id: string, move: { to: string; direction: MoveDirection; kind?: MoveKind }): Promise<void>;
  /** The move is done: the board stays archived, marked as moved to `to`. */
  left(id: string, to: string): void;
  /** The move was cancelled: the board runs again as it was. */
  stay(id: string): Promise<void>;
  /** Deletes a board a move left, making an empty one first when no other runs. Throws as `delete` does. */
  removeLeft(id: string): Promise<{ made: ListedBoard | null }>;
  /** Told when the owner turns a board back on while a move of it is under way, so the move ends. */
  onRestoreMoving: ((id: string) => void) | null;
}

const USED_EVERY_MS = 60 * 1000;
/** How often a cloud server looks for moves that ran out of time. */
const MOVE_SWEEP_MS = 60 * 1000;
/** How long a runtime that was replaced keeps its database open, for what was still under way to end on a refusal. */
const CLOSE_AFTER_MS = 10 * 1000;
const FIRST_BOARD_NAME = "Main";
const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

const newId = (): string => Array.from({ length: 8 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");

/** When a board from before there was a list was made, as far as its database can say: at its first migration. */
function madeAt(db: Db): string {
  const row = db.prepare("SELECT min(applied_at) AS at FROM migrations").get() as { at: string | null };
  return row.at ?? new Date().toISOString();
}

const lastChangeIn = (db: Db): string | null =>
  (db.prepare("SELECT max(updated_at) AS at FROM tasks").get() as { at: string | null }).at;

const taskCountIn = (db: Db): number =>
  (db.prepare("SELECT count(*) AS n FROM tasks WHERE deleted_at IS NULL").get() as { n: number }).n;

/**
 * Opens the server's list and every board on it. A board that can't be opened is kept with the reason; throws when none
 * of those that should run can be, as a server without a board is of no use, and when the list itself can't be read.
 */
export function openBoards(deps: BoardHostDeps): BoardHost {
  const { config, overrides } = deps;
  const log = overrides?.log ?? console;
  const inMemory = config.dbPath === ":memory:";
  // A server move's copy goes in place before anything opens the old files (ADR 0043).
  if (config.role === "cortex" && !inMemory) applySwitch(config.homeDir);
  const store = openServerStore(inMemory ? ":memory:" : join(config.homeDir, SERVER_DB_FILE));
  const runtimes = new Map<string, Runtime>();
  const priceList = newPriceList();
  // Counted for the server: with a count for each board, every board would be another round of tries.
  const wrongCodes = createFailureLimit(() => new Date());
  const failedSignIns = createFailureLimit(() => new Date());
  const appSignIns = createAppSignInCodes();
  let started = false;
  // One change to the list at a time: each is a few steps, some of which wait.
  let queue: Promise<unknown> = Promise.resolve();

  const records = () => store.boards.all();
  const recordOf = (id: string): BoardRecord => {
    const record = store.boards.get(id);
    if (!record) throw notFound("Board", id);
    return record;
  };
  const firstRecord = () => records().find((b) => b.first) ?? null;
  /** Whether a move under way is taking this board away: not yet committed or cancelled on either side. */
  const leavingNow = (id: string): boolean =>
    store.moves.all("computer").some((m) => m.boardId === id && !isMoveOver(m.state as MoveStage)) ||
    store.moves.all("cortex").some((m) => m.boardId === id && (m.state === "allowed" || m.state === "exported"));
  const mirror = createMirror(
    store,
    () => {
      const first = inMemory ? null : firstRecord();
      // Opening a database makes one: a board whose file is missing has to stay without, and say so.
      return first && existsSync(config.dbPath) ? { id: first.id, dbPath: config.dbPath } : null;
    },
    log,
  );
  store.onWrite(() => mirror.changed());
  const copies =
    config.role === "cortex" && config.bucket && !inMemory
      ? createBucketCopies({
          bucket: config.bucket,
          homeDir: config.homeDir,
          boards: store.boards,
          log,
          ...(overrides?.bucketFetch ? { fetch: overrides.bucketFetch } : {}),
          ...(overrides?.now ? { now: overrides.now } : {}),
        })
      : null;

  const defaultId = (): string => {
    const all = records();
    // A board that couldn't be opened answers nothing, not even the migration screen: once a migration has archived
    // every other board, the one it left read-only serves the server's own pages instead.
    const opens = (b: BoardRecord) => !runtimes.get(b.id)?.error;
    return (
      all.find((b) => b.archivedAt === null && opens(b)) ??
      all.find(opens) ??
      all.find((b) => b.archivedAt === null) ??
      all[0]!
    ).id;
  };
  const running = (): Array<{ record: BoardRecord; ctx: BoardContext }> =>
    records().flatMap((record) => {
      const ctx = runtimes.get(record.id)?.ctx;
      return ctx && record.archivedAt === null ? [{ record, ctx }] : [];
    });
  const atWork = (ctx: BoardContext): number => agentsAtWork(ctx.services, new Date());
  const changed = (): void => {
    for (const { ctx } of runtimes.values()) ctx?.bus.publish({ type: "boards.changed" });
    machines.boardsChanged();
  };
  const pagePath = (id: string): string => {
    const record = store.boards.get(id);
    return record?.first && record.archivedAt === null ? "" : boardBasePath(id);
  };

  const machineBoards = (): MachineBoard[] => running().map(({ record, ctx }) => ({ id: record.id, ctx }));
  const machines = createSharedMachines({
    store,
    homeDir: inMemory ? null : config.homeDir,
    boardFolders: () => records().map((record) => dirname(boardConfig(config, record).dbPath)),
    running: machineBoards,
    // While the whole server moves away (ADR 0043) its boards are archived, and its machines stay connected through
    // them: the move reaches a machine that hosts the new Cortex, or runs the old one again, that way. A migration into
    // Cortex (#399) archives them too, and points the machines at Cortex over those connections.
    leaving: () =>
      host.serverMoves?.leaving() || host.moves.migration?.keepsMachines()
        ? records().flatMap((record) => {
            const ctx = runtimes.get(record.id)?.ctx;
            return ctx ? [{ id: record.id, ctx }] : [];
          })
        : [],
    boardOfDevice(deviceId) {
      const boardId = store.devices.get(deviceId)?.boardId;
      return machineBoards().find((board) => board.id === boardId) ?? null;
    },
    nameOf: (id) => store.boards.get(id)?.name ?? id,
    identityOf: ({ id, ctx }) => ({
      instanceId: ctx.instanceId,
      name: boardLabel(ctx.services.settings.get().machineName, scope(id)),
    }),
    defaultLimits() {
      const first = machineBoards().find((board) => board.id === defaultId());
      return first ? limitsOf(first.ctx.services.sail.engine()) : null;
    },
    asks: config.role === "cortex",
    log,
  });

  const usedAt = new Map<string, number>();
  const scope = (id: string): BoardScope => ({
    boardId: id,
    basePath: boardBasePath(id),
    pagePath: () => pagePath(id),
    name: () => store.boards.get(id)?.name ?? id,
    ref: () => {
      const all = records();
      const record = all.length > 1 ? all.find((b) => b.id === id) : undefined;
      return record ? { id, name: record.name } : null;
    },
    boards: host,
    defaultMachineName: () => {
      const record = store.boards.get(id);
      if (!record || record.first) return null;
      const first = firstRecord();
      const named = first && runtimes.get(first.id)?.ctx?.services.settings.get();
      const ownName = named && !(config.role === "cortex" && named.machineNameIsDefault) ? named.machineName : null;
      const base = config.role === "cortex" ? CLOUD_MACHINE_NAME : machineNameFrom(hostname());
      return boardMachineName(ownName ?? base, record);
    },
    otherBackupRemote: () =>
      records()
        .filter((record) => record.id !== id)
        .map((record) => runtimes.get(record.id)?.ctx?.services.settings.get().backupRemote)
        .find((remote) => remote) ?? null,
    devices: store.devices,
    connectors: store.connectors,
    passkeys: store.passkeys,
    settings: store.settings,
    secrets: store.secrets,
    write: (fn) => store.write(fn),
    readOnly: () => {
      const record = store.boards.get(id);
      if (!record || record.archivedAt === null) return null;
      if (record.moved) return movedRefusal(record.name, record.moved);
      return `The board "${record.name}" is archived, so nothing on it can be changed. The user can restore it in Settings, under Boards.`;
    },
    listCopyProblem: () => copies?.problem() ?? null,
    zoneSet(zone, moved) {
      for (const { record, ctx } of running()) {
        try {
          followZone(ctx, zone, moved);
        } catch (error) {
          log.warn(`[boards] couldn't start the schedules of ${record.name} again: ${messageOf(error)}`);
        }
      }
    },
    agentsElsewhere: () => running().reduce((sum, b) => (b.record.id === id ? sum : sum + atWork(b.ctx)), 0),
    otherBoardsOn: (machineId, at) => otherBoardsOn(running(), id, machineId, at),
    wrongCodes,
    failedSignIns,
    appSignIns,
    priceList,
    machines,
    moves: () => host.moves,
    projectMoves: () => host.projectMoves,
    serverMoves: () => host.serverMoves,
    bringing: () => host.bringing,
    used() {
      const now = Date.now();
      if (now - (usedAt.get(id) ?? 0) < USED_EVERY_MS || store.boards.get(id)?.archivedAt !== null) return;
      usedAt.set(id, now);
      store.boards.touch(id, new Date(now).toISOString());
    },
  });

  /** A list of more than one board says where each is, so one whose file is gone isn't started anew as an empty one. */
  const requireFile = (record: BoardRecord, path: string): void => {
    if (inMemory || existsSync(path) || (record.first && records().length === 1)) return;
    throw new Error(`Its database isn't there: ${path}`);
  };

  const showHostedRunner = (ctx: BoardContext): boolean => {
    const hosted = deps.hostedRunner?.();
    if (!hosted) return false;
    ctx.hostedRunner = hosted;
    // Nothing is published when a setting changes; the runner's copy of the T3 token follows the default board's from here.
    const { settings } = ctx.services;
    const update = settings.update.bind(settings);
    settings.update = (input) => {
      const result = update(input);
      if (input.t3Token !== undefined) hosted.syncT3Token();
      return result;
    };
    const setT3Access = settings.setT3Access.bind(settings);
    settings.setT3Access = (access) => {
      setT3Access(access);
      hosted.syncT3Token();
    };
    return true;
  };

  const open = (record: BoardRecord): Runtime => {
    const boards = boardConfig(config, record);
    let ctx: BoardContext | null = null;
    try {
      requireFile(record, boards.dbPath);
      ctx = createContext(boards, overrides, scope(record.id));
      // Behind the refusals: whatever writes without asking first is stopped by the database.
      if (record.archivedAt !== null) ctx.db.exec("PRAGMA query_only = ON");
      // Machines added or removed while it was archived, couldn't be opened or wasn't made yet.
      else machines.follow({ id: record.id, ctx });
      showHostedRunner(ctx);
      return { id: record.id, ctx, error: null, fetch: deps.app(ctx), stop: null };
    } catch (cause) {
      ctx?.db.close();
      const error = messageOf(cause);
      log.warn(`[boards] couldn't open ${record.name}: ${error}`);
      const why = `The board "${record.name}" couldn't be opened: ${error}`;
      return {
        id: record.id,
        ctx: null,
        error,
        cause,
        fetch: deps.closedApp(host, { id: record.id, why }),
        stop: null,
      };
    }
  };
  const start = (runtime: Runtime): void => {
    const record = store.boards.get(runtime.id);
    if (!started || !runtime.ctx || runtime.stop || !record) return;
    const { ctx } = runtime;
    const work = record.archivedAt === null ? startWork : startArchived;
    const begin = () => work(ctx, { pollers: config.pollers });
    // Its lines say which board they are about, once there is another.
    runtime.stop = record.first ? begin() : withLogPrefix(`[${record.name}]`, begin);
  };
  /** Databases of runtimes that were replaced, with what closes each. */
  const closing = new Set<() => void>();
  const shut = (runtime: Runtime | undefined, { later = false } = {}): void => {
    const ctx = runtime?.ctx;
    if (!runtime || !ctx) return;
    runtime.stop?.();
    runtime.stop = null;
    runtime.ctx = null;
    ctx.bus.end();
    if (!later) return ctx.db.close();
    const close = () => {
      clearTimeout(timer);
      closing.delete(close);
      ctx.db.close();
    };
    const timer = setTimeout(close, CLOSE_AFTER_MS).unref();
    closing.add(close);
  };
  /** Opens a board again as the list now has it. Pages and streams of the runtime before it end. */
  const reopen = (id: string, beforeStart?: (ctx: BoardContext) => void): Runtime => {
    shut(runtimes.get(id), { later: true });
    const runtime = open(recordOf(id));
    runtimes.set(id, runtime);
    if (runtime.ctx) beforeStart?.(runtime.ctx);
    start(runtime);
    return runtime;
  };

  const requireFreeName = (name: string, except?: string): void => {
    const taken = records().find((b) => b.id !== except && b.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new AppError("CONFLICT", `There is a board named "${taken.name}" already`);
  };

  const listed = (record: BoardRecord): ListedBoard => {
    const runtime = runtimes.get(record.id);
    let error = runtime?.error ?? null;
    let taskCount: number | null = null;
    let lastChange: string | null = null;
    if (runtime?.ctx) {
      try {
        taskCount = taskCountIn(runtime.ctx.db);
        lastChange = lastChangeIn(runtime.ctx.db);
      } catch (cause) {
        error = messageOf(cause);
      }
    }
    return {
      id: record.id,
      name: record.name,
      color: record.color,
      state: record.archivedAt !== null ? "archived" : error === null ? "open" : "failed",
      error,
      isDefault: record.id === defaultId(),
      createdAt: record.createdAt,
      lastUsedAt: [record.lastUsedAt, lastChange].reduce((a, b) => (a && b ? (a > b ? a : b) : (a ?? b))),
      archivedAt: record.archivedAt,
      taskCount,
      folder: boardFolder(config, record),
      path: `${pagePath(record.id)}/`,
      moved: record.moved ?? null,
    };
  };

  const inTurn = <T>(work: () => T | Promise<T>): Promise<T> => {
    const result = queue.then(work, work);
    queue = result.catch(() => undefined);
    return result;
  };

  const freeName = (wanted: string): string => {
    const taken = new Set(records().map((b) => b.name.toLowerCase()));
    if (!taken.has(wanted.toLowerCase())) return wanted;
    // "Main 2" taken too becomes "Main 3", not "Main 2 2".
    const base = wanted.replace(/ \d+$/, "").slice(0, 55);
    for (let n = 2; ; n += 1) {
      const name = `${base} ${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
  };
  const stagedRecord = (id: string): BoardRecord => ({
    id,
    name: id,
    color: 0,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    archivedAt: null,
    first: false,
  });
  const moving: MovingBoards = {
    onRestoreMoving: null,
    contextOf: (id) => runtimes.get(id)?.ctx ?? null,
    attachmentsDirOf: (id) => boardConfig(config, recordOf(id)).attachmentsDir,
    stage() {
      const known = new Set([...records(), ...store.boards.deleted()].map((b) => b.id));
      let id = newId();
      while (known.has(id) || existsSync(boardFolder(config, stagedRecord(id)))) id = newId();
      const place = boardConfig(config, stagedRecord(id));
      return { id, dbPath: place.dbPath, attachmentsDir: place.attachmentsDir, folder: place.homeDir };
    },
    listStaged: (id, { name, color }) =>
      inTurn(() => {
        if (store.boards.get(id)) return listed(recordOf(id));
        const now = new Date().toISOString();
        const record: BoardRecord = {
          ...stagedRecord(id),
          name: freeName(name),
          color,
          createdAt: now,
          lastUsedAt: now,
        };
        store.write(() => store.boards.add(record));
        const { error } = reopen(id);
        if (error !== null) {
          store.write(() => store.boards.forget(id));
          shut(runtimes.get(id));
          runtimes.delete(id);
          throw new AppError("INTERNAL", `The new board couldn't be opened: ${error}`);
        }
        logInfo(log, "boards", `a move brought the board ${record.name}`);
        changed();
        return listed(record);
      }),
    checkStaged(id) {
      if (store.boards.get(id)) return;
      const runtime = open(stagedRecord(id));
      shut(runtime);
      if (runtime.error !== null) throw new AppError("INTERNAL", `The new board couldn't be opened: ${runtime.error}`);
    },
    dropStaged(id) {
      if (store.boards.get(id) || inMemory) return;
      rmSync(boardFolder(config, stagedRecord(id)), { recursive: true, force: true });
    },
    leave: (id, { to, direction, kind }) =>
      inTurn(() => {
        const record = recordOf(id);
        if (record.archivedAt !== null) {
          throw new AppError("CONFLICT", `"${record.name}" is archived. Restore it before moving it.`);
        }
        const ctx = runtimes.get(id)?.ctx;
        if (!ctx) throw new AppError("CONFLICT", `"${record.name}" can't be opened, so it can't be moved`);
        // Again as it goes off: something may have started since the owner looked.
        const refusals = moveRefusals(ctx, direction, { kind });
        if (refusals.length > 0) throw new AppError("CONFLICT", refusalText(refusals), { refusals });
        const at = new Date().toISOString();
        store.write(() => {
          store.boards.setArchived(id, at);
          store.boards.setMoved(id, { state: "moving", to, at });
        });
        reopen(id);
        logInfo(log, "boards", `archived ${record.name} to move it to ${to}`);
        changed();
      }),
    left(id, to) {
      const record = store.boards.get(id);
      if (!record) return;
      store.write(() => store.boards.setMoved(id, { state: "moved", to, at: new Date().toISOString() }));
      changed();
    },
    stay: (id) =>
      inTurn(() => {
        const record = store.boards.get(id);
        if (!record?.moved || record.archivedAt === null) return;
        store.write(() => {
          store.boards.setArchived(id, null);
          store.boards.setMoved(id, null);
        });
        reopen(id);
        logInfo(log, "boards", `${record.name} runs again: its move was cancelled`);
        changed();
      }),
    async removeLeft(id) {
      const record = recordOf(id);
      let made: ListedBoard | null = null;
      if (records().every((b) => b.id === id || b.archivedAt !== null)) {
        made = await host.create({ name: freeName(FIRST_BOARD_NAME), color: record.color }, id);
      }
      await host.delete(id, record.name);
      return { made };
    },
  };

  const host: BoardHost = {
    moving,
    moves: { computer: null, cortex: null, migration: null },
    serverMoves: null,
    bringing: null,
    projectMoves: null as unknown as ProjectMoves,
    store,
    config,
    failedSignIns,
    appSignIns,
    scope,
    defaultId,
    first: firstRecord,
    list: () => records().map(listed),
    all: () =>
      records().map(({ id, name, archivedAt, moved }) => {
        const error = runtimes.get(id)?.error ?? null;
        const state = archivedAt !== null ? "archived" : error === null ? "open" : "failed";
        return { id, name, error, state, moved: moved ?? null };
      }),
    contexts: () => [...runtimes.values()].flatMap(({ ctx }) => (ctx ? [ctx] : [])),
    readable() {
      const first = defaultId();
      const order = (r: BoardRecord) => (r.id === first ? 0 : r.archivedAt === null ? 1 : 2);
      return records()
        .toSorted((a, b) => order(a) - order(b))
        .flatMap((record): ReadableBoard[] => {
          const runtime = runtimes.get(record.id);
          if (!runtime?.ctx) return [];
          return [
            {
              id: record.id,
              name: record.name,
              archived: record.archivedAt !== null,
              ctx: runtime.ctx,
              fetch: async (request, env) => runtime.fetch(request, env),
            },
          ];
        });
    },
    several: () => records().filter((b) => b.archivedAt === null).length > 1,
    fetchOf: (id) => runtimes.get(id)?.fetch ?? null,
    // One whose board is archived works for the others (ADR 0038).
    boardOfCredential: (token) => {
      const boardId = store.devices.get(token.split(".")[0]!)?.boardId;
      return running().some(({ record }) => record.id === boardId) ? (boardId ?? null) : null;
    },
    boardOfJoinCode: (code) => running().find(({ ctx }) => ctx.services.joinCodes.issued(code))?.record.id ?? null,

    create: ({ name, color }, from) =>
      inTurn(() => {
        requireFreeName(name);
        const source = runtimes.get(from)?.ctx;
        if (!source) throw new AppError("CONFLICT", "This board can't be read, so a new one can't take its settings");
        const known = new Set([...records(), ...store.boards.deleted()].map((b) => b.id));
        let id = newId();
        while (known.has(id)) id = newId();
        const now = new Date().toISOString();
        const record: BoardRecord = {
          id,
          name,
          color,
          createdAt: now,
          lastUsedAt: now,
          archivedAt: null,
          first: false,
        };
        const folder = boardFolder(config, record);
        try {
          mkdirSync(folder, { recursive: true });
          const db = openDatabase(boardConfig(config, record).dbPath);
          try {
            copySettings(source.db, db);
          } finally {
            db.close();
          }
        } catch (error) {
          rmSync(folder, { recursive: true, force: true });
          throw error;
        }
        // Listed only once it is whole: a server that stops before this leaves a folder nothing reads.
        store.write(() => store.boards.add(record));
        const { error } = reopen(id);
        if (error !== null) {
          store.write(() => store.boards.forget(id));
          runtimes.delete(id);
          rmSync(folder, { recursive: true, force: true });
          throw new AppError("INTERNAL", `The new board couldn't be opened: ${error}`);
        }
        logInfo(log, "boards", `made the board ${name} in ${folder}`);
        changed();
        return listed(record);
      }),

    update(id, input) {
      const record = recordOf(id);
      const name = input.name ?? record.name;
      requireFreeName(name, id);
      store.write(() => store.boards.update(id, { name, color: input.color ?? record.color }));
      changed();
      return listed(recordOf(id));
    },

    archive: (id) =>
      inTurn(async () => {
        const record = recordOf(id);
        if (record.archivedAt !== null) return listed(record);
        if (running().every((b) => b.record.id === id)) {
          throw new AppError("CONFLICT", `"${record.name}" is the only board that runs: make or restore another first`);
        }
        const ctx = runtimes.get(id)?.ctx;
        const work = ctx ? activeWork(ctx) : null;
        if (work) {
          const on = work.tasks.length > 0 ? ` (${work.tasks.join(", ")})` : "";
          throw new AppError(
            "CONFLICT",
            `Agents are at work for "${record.name}"${on}. Wait for them to finish, or stop them first.`,
          );
        }
        if (ctx) await takeBackHeld(ctx, record.name);
        store.write(() => store.boards.setArchived(id, new Date().toISOString()));
        reopen(id);
        logInfo(log, "boards", `archived ${record.name}`);
        changed();
        return listed(recordOf(id));
      }),

    restore: (id) =>
      inTurn(() => {
        const record = recordOf(id);
        // The owner turns it back on knowing the copy elsewhere won't match it: a move under way ends here.
        if (record.moved?.state === "moving") moving.onRestoreMoving?.(id);
        if (record.archivedAt !== null) {
          store.write(() => {
            store.boards.setArchived(id, null);
            store.boards.setMoved(id, null);
          });
        } else if (runtimes.get(id)?.ctx) return listed(record);
        // A copy of it runs elsewhere: nothing of it starts by itself until the owner says so.
        const { error } = reopen(id, record.moved ? (ctx) => ctx.services.sail.setPaused(true) : undefined);
        if (error !== null) {
          if (record.archivedAt !== null) {
            store.write(() => {
              store.boards.setArchived(id, record.archivedAt);
              store.boards.setMoved(id, record.moved ?? null);
            });
          }
          changed();
          throw new AppError("CONFLICT", `"${record.name}" couldn't be opened: ${error}`);
        }
        logInfo(log, "boards", `restored ${record.name}`);
        changed();
        return listed(recordOf(id));
      }),

    delete: (id, typed) =>
      inTurn(async () => {
        const record = recordOf(id);
        if (record.archivedAt === null && runtimes.get(id)?.ctx) {
          throw new AppError("CONFLICT", `"${record.name}" is running. Archive it first.`);
        }
        // Mid-move this board may be the only whole copy: the move settles first. One that ended stays deletable.
        if (record.moved?.state === "moving" && leavingNow(id)) {
          throw new AppError(
            "CONFLICT",
            `"${record.name}" is being moved. Cancel the move, or wait for it to end, then delete it.`,
          );
        }
        if (
          records()
            .filter((b) => b.id !== id)
            .every((b) => b.archivedAt !== null)
        ) {
          throw new AppError(
            "CONFLICT",
            `"${record.name}" is the only board that isn't archived, so it can't be deleted`,
          );
        }
        if (!typedBoardName(typed, record.name)) {
          throw new AppError("VALIDATION", `That isn't the board's name. Type "${record.name}" to delete it.`);
        }
        // Sessions in them outlive an archived board, so what they left is only known by looking.
        const runGit = overrides?.runGit ?? defaultRunGit;
        const worktrees = inMemory ? [] : worktreesUnder(boardConfig(config, record).worktreesDir);
        const unsaved = await uncommittedWork(runGit, worktrees);
        if (unsaved.length > 0) {
          throw new AppError(
            "CONFLICT",
            `Deleting "${record.name}" removes its worktrees, and ${unsaved.length === 1 ? "one has" : `${unsaved.length} have`} ` +
              `changes that aren't committed, or can't be read: ${unsaved.join(", ")}. Commit the changes or remove the folder first.`,
          );
        }
        shut(runtimes.get(id));
        runtimes.delete(id);
        for (const close of closing) close();
        if (record.first) mirror.flush();
        store.write(() => {
          store.boards.delete(record, new Date().toISOString());
          // Its machines work for the other boards too, with the same credentials.
          if (machines.ready()) store.devices.moveOfBoard(id, defaultId());
          else store.devices.deleteOfBoard(id);
        });
        // By git, so that their repositories don't keep the branches for folders that are gone. The branches stay.
        for (const path of worktrees) {
          await removeWorktree(runGit, path, { branchPrefixes: [] }).catch((error: unknown) =>
            log.warn(`[boards] git still lists the worktree ${path}: ${messageOf(error)}`),
          );
        }
        machines.boardDeleted(id);
        const left = removeBoardFiles(config, record);
        store.boards.setFilesLeft(id, left);
        if (left.length > 0) log.warn(`[boards] some files of ${record.name} are in use and go at the next start`);
        logInfo(log, "boards", `deleted ${record.name}`);
        changed();
      }),

    machines: () =>
      new Map(
        [...runtimes.values()].flatMap(({ id, ctx }) =>
          ctx ? [...machinesOf(ctx.integrations)].map(([device, machine]) => [device, { ...machine, board: id }]) : [],
        ),
      ),
    credentialRevoked: (deviceId) => {
      for (const { ctx } of runtimes.values()) ctx?.integrations.fleet.credentialRevoked(deviceId);
    },

    withHostedRunner() {
      for (const runtime of runtimes.values()) {
        if (!runtime.ctx || !showHostedRunner(runtime.ctx)) continue;
        runtime.fetch = deps.app(runtime.ctx);
      }
    },
    start() {
      started = true;
      for (const runtime of runtimes.values()) start(runtime);
      if (config.pollers) copies?.start();
      tidyMoves();
      host.moves.computer?.resume();
      host.moves.migration?.resume();
      host.serverMoves?.start();
      const { cortex } = host.moves;
      if (cortex) {
        const sweep = () => {
          void cortex.sweep();
          void host.bringing?.sweep().catch((error: unknown) => log.warn(`[boards] ${messageOf(error)}`));
        };
        sweep();
        sweepTimer = setInterval(sweep, MOVE_SWEEP_MS).unref();
      }
    },
    close() {
      host.moves.computer?.close();
      host.serverMoves?.close();
      clearInterval(sweepTimer);
      copies?.stop();
      mirror.flush();
      for (const close of closing) close();
      for (const runtime of runtimes.values()) shut(runtime);
      machines.connections.close();
      store.close();
    },
  };

  /**
   * What a move left behind when the server stopped in the middle of it (docs/features/board-moves.md#when-it-fails):
   * the parts of a move that is over or forgotten, and a board built for one that ended without listing it.
   */
  const tidyMoves = () => {
    const moves = [...store.moves.all("computer"), ...store.moves.all("cortex")];
    const going = new Set(
      moves
        .filter((m) =>
          m.side === "computer"
            ? !isMoveOver(m.state as MoveStage)
            : m.state !== "committed" && m.state !== "cancelled",
        )
        .map((m) => m.id),
    );
    for (const id of partsFolders(config.homeDir)) if (!going.has(id)) removeParts(partsDir(config.homeDir, id));
    for (const move of moves) if (!going.has(move.id) && move.newBoardId) host.moving.dropStaged(move.newBoardId);
  };

  const now = () => overrides?.now?.() ?? new Date();
  let sweepTimer: NodeJS.Timeout | undefined;
  // The board's own runner and the computer's background service: the machines its folders are on.
  const runners =
    overrides?.moveRunners ??
    (() =>
      [hostedRunnerHome(config), config.otherRunnerHome].flatMap((home) =>
        home && !inMemory ? (readInstanceId(home) ?? []) : [],
      ));
  host.moves =
    config.role === "cortex"
      ? {
          computer: null,
          cortex: createCortexMoves(host, {
            log,
            now,
            ownRunner: () => overrides?.cortexOwnRunner?.() ?? deps.ownRunner?.() ?? null,
          }),
          migration: null,
        }
      : {
          migration: null,
          cortex: null,
          computer: createComputerMoves(host, {
            fetch: overrides?.moveFetch ?? fetch,
            runners,
            runGit: overrides?.runGit ?? defaultRunGit,
            log,
            now,
            port: () => config.port,
          }),
        };
  if (host.moves.computer) {
    host.moves.migration = createMigration(host, host.moves.computer, {
      fetch: overrides?.moveFetch ?? fetch,
      log,
      now,
      port: () => config.port,
      ownRunner: () => (inMemory ? null : readInstanceId(hostedRunnerHome(config))),
      runners,
    });
  }
  host.serverMoves =
    config.role === "cortex"
      ? createServerMoves(host, {
          log,
          now,
          ...(overrides?.moveFetch ? { fetch: overrides.moveFetch } : {}),
          ownRunner: () => deps.ownRunner?.() ?? null,
        })
      : null;
  host.bringing =
    config.role === "cortex"
      ? createBoardBringing(host, {
          log,
          now,
          runGit: overrides?.runGit ?? defaultRunGit,
          ownRunner: () => overrides?.cortexOwnRunner?.() ?? deps.ownRunner?.() ?? null,
        })
      : null;
  host.projectMoves = createProjectMoves(host, {
    log,
    ...(overrides?.projectMoveCrash ? { crash: overrides.projectMoveCrash } : {}),
  });
  moving.onRestoreMoving = (id) => {
    host.moves.computer?.restoredWhileMoving(id);
    host.moves.cortex?.restoredWhileMoving(id);
  };

  try {
    prepare();
    // Before any board starts its work: a project a stopped move left on two boards, or half on one, is settled.
    host.projectMoves.recover();
  } catch (error) {
    for (const runtime of runtimes.values()) shut(runtime);
    store.close();
    throw error;
  }
  return host;

  function prepare(): void {
    /** Whether the data dir still has the deleted first board's database, which nothing may take for a board again. */
    let deletedStays = false;
    for (const gone of store.boards.deleted()) {
      if (gone.filesLeft?.length === 0) continue;
      const whose = gone.first ? databaseInDataDir(gone) : "none";
      if (whose === "another") {
        // The files beside it are that board's too by now.
        store.boards.setFilesLeft(gone.id, []);
        continue;
      }
      if (whose === "unknown") {
        log.warn(`[boards] ${config.dbPath} can't be read, so it stays, though its board may be one that was deleted`);
        deletedStays = true;
        continue;
      }
      const left = removeBoardFiles(config, gone, gone.filesLeft);
      store.boards.setFilesLeft(gone.id, left);
      if (gone.first && left.includes(BOARD_DB_FILE)) deletedStays = true;
    }
    // A database in the data dir that no board on the list has: the one board of a version before this, or one such a
    // version made after the first board was deleted here.
    let first = firstRecord();
    if (!first && (records().length === 0 || (!inMemory && !deletedStays && existsSync(config.dbPath)))) {
      first = adopt();
    }
    if (first && !inMemory && existsSync(config.dbPath)) {
      try {
        takeIn(store, { id: first.id, dbPath: config.dbPath });
      } catch (error) {
        // The board itself says so in a moment, when it is opened.
        log.warn(`[boards] couldn't read the first board's copy of the devices: ${messageOf(error)}`);
      }
    }
    // Before any board is opened: they read the local time of dates from then on.
    const zone = config.role === "cortex" ? storedTimeZone(store) : null;
    if (zone) applyTimeZone(zone);
    for (const record of records()) runtimes.set(record.id, open(record));
    // No board left running happens only by moves (ADR 0037): the server starts, to show where they went. A migration
    // moves every board that opens and leaves one that doesn't where it was.
    const broken = (b: BoardRecord) => b.archivedAt === null && Boolean(runtimes.get(b.id)?.error);
    const allMoved =
      records().every((b) => b.archivedAt !== null || broken(b)) &&
      (!records().some(broken) || records().some((b) => b.archivedAt !== null && b.moved)) &&
      host.readable().length > 0;
    if (running().length === 0 && !allMoved) {
      const failed = records().find((b) => b.archivedAt === null) ?? records()[0]!;
      throw runtimes.get(failed.id)?.cause ?? new Error("No board could be opened");
    }
    const firstCtx = first ? runtimes.get(first.id)?.ctx : null;
    const readable = [...runtimes.values()].flatMap(({ id, ctx }) => (ctx ? [{ id, ctx }] : []));
    machines.takeIn(readable, first && firstCtx ? { id: first.id, ctx: firstCtx } : null);
    mirror.changed();
  }

  /** Whose database the data dir has, after its board was deleted: an older version makes a new one once it is gone. */
  function databaseInDataDir({ filesLeft, deletedAt }: DeletedBoard): "none" | "deleted" | "another" | "unknown" {
    if (inMemory || !existsSync(config.dbPath)) return "none";
    if (filesLeft && !filesLeft.includes(BOARD_DB_FILE)) return "another";
    try {
      const db = new DatabaseSync(config.dbPath, { readOnly: true });
      try {
        return madeAt(db) > deletedAt ? "another" : "deleted";
      } finally {
        db.close();
      }
    } catch {
      return "unknown";
    }
  }

  /** Puts the board in the data dir itself on the list. */
  function adopt(): BoardRecord {
    const db = inMemory ? null : openDatabase(config.dbPath);
    try {
      const taken = new Set(records().map((b) => b.name.toLowerCase()));
      const record: BoardRecord = {
        id: newId(),
        name: taken.has(FIRST_BOARD_NAME.toLowerCase())
          ? `${FIRST_BOARD_NAME} ${records().length + 1}`
          : FIRST_BOARD_NAME,
        color: nextBoardColor(records().map((b) => b.color)),
        createdAt: db ? madeAt(db) : new Date().toISOString(),
        lastUsedAt: null,
        archivedAt: null,
        first: true,
      };
      store.write(() => store.boards.add(record));
      return record;
    } finally {
      db?.close();
    }
  }
}

/**
 * Takes back the tasks the board's machines hold, before it is archived: an archived board reads no machine's log, and
 * its machines would work on for nobody. Refuses, naming them, while a machine that holds some can't be reached.
 */
async function takeBackHeld({ services, integrations }: BoardContext, name: string): Promise<void> {
  const holding = integrations.fleet
    .list()
    .machines.filter((machine) => services.holds.forMachine(machine.id).length > 0);
  const away = holding.filter((machine) => machine.connection !== "connected").map((machine) => machine.name);
  if (away.length > 0) {
    throw new AppError(
      "CONFLICT",
      `${away.join(" and ")} ${away.length === 1 ? "holds" : "hold"} tasks of "${name}" and can't be reached now. ` +
        "Take them back on their cards, by force if a machine is gone for good, then archive it.",
    );
  }
  for (const machine of holding) {
    for (const hold of services.holds.forMachine(machine.id)) {
      await integrations.fleetSync.release(hold.taskId, {}, "user");
    }
  }
}

/**
 * What archiving a board would cut short, or null: Sail's runs and their agents, here and on its machines, and the
 * sessions and threads of its tasks that are at work, whoever started them. With the tasks, as far as they are known.
 * Not those of archived tasks or removed machines: their status isn't read any more, so it could say so for good.
 */
function activeWork({ services }: BoardContext): { tasks: string[] } | null {
  const now = new Date();
  const runs = services.sail.status().active;
  const ofRuns = new Set(runs.map((run) => run.taskId));
  const machines = new Set(services.fleet.list().map((machine) => machine.instanceId));
  const readHere = (link: TaskLink) => {
    const machine = linkMachineOf(link);
    return machine === null || machines.has(machine);
  };
  const atWork = services.tasks
    .summaries()
    .filter((task) => ofRuns.has(task.id) || linkedAgents(task, now.getTime()).some(readHere));
  if (atWork.length === 0 && !runs.some((run) => run.machine) && agentsAtWork(services, now) === 0) return null;
  return { tasks: atWork.map(taskLabel) };
}
