import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MachinePairing } from "../fleet/runner/outward.ts";
import {
  boardAddressNames,
  boardBasePath,
  boardMachineName,
  linkedAgents,
  limitsOf,
  linkMachineOf,
  movedRefusal,
  nextHue,
  taskLabel,
  typedBoardName,
  type BringingSail,
  type ListedBoard,
  type TaskLink,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { Config } from "../config.ts";
import { createContext } from "../context.ts";
import { openDatabase, type Db } from "../db/database.ts";
import type { BoardRecord, DeletedBoard } from "../db/repos/boards.ts";
import { AppError, notFound } from "../errors.ts";
import { machinesByDevice, serverMachines } from "../fleet/cortex/deviceMachines.ts";
import { createCommands, type Commands } from "../commands/index.ts";
import { CLOUD_MACHINE_NAME, createCortexBackup, type CortexBackup } from "../cortexBackup/index.ts";
import { takeOverBackups } from "../cortexBackup/takeOver.ts";
import { defaultRunGit } from "../integrations/backup/backup.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { createSharedGitLogins } from "../integrations/index.ts";
import { createUpdateCheck, type UpdateCheck } from "../integrations/updateCheck.ts";
import type { CortexUpdateHere } from "../server.ts";
import { createCortexUpdater, workOn, type CortexUpdater } from "../updates/updater.ts";
import { newPriceList } from "../integrations/usage/modelPrices.ts";
import { logInfo, messageOf } from "../integrations/util.ts";
import { withLogPrefix } from "../logging.ts";
import { agentsAtWork } from "../sail/capacity.ts";
import { otherBoardsOn } from "./machineShare.ts";
import { removeWorktree, uncommittedWork, worktreesUnder } from "../sail/worktrees.ts";
import { moveRefusals, refusalText } from "../serverMoves/checks.ts";
import { createServerMoves, type ServerMoves } from "../serverMoves/index.ts";
import { applySwitch } from "../serverMoves/staged.ts";
import { createProjectMoves, type ProjectMoves } from "../projectMoves/index.ts";
import { createCliSignIns, type CliSignIns } from "../services/access/cliSignIn.ts";
import { createAppSignInCodes, type AppSignInCodes } from "../services/access/appSignIn.ts";
import { SAIL_PAUSED_KEY } from "../services/sailKeys.ts";
import { sailOnBoard, sailOnRunningBoard, sailSwitchedOn } from "../services/sailOn.ts";
import { noSharedChange, type SharedChange } from "../services/sharedRepos.ts";
import { createFailureLimit, type FailureLimit } from "../services/access/failureLimit.ts";
import { applyTimeZone, storedTimeZone } from "../services/timeZone.ts";
import { createBucketCopies } from "./bucketCopies.ts";
import { addShared, cutOver, sharedIsSet, takeShared } from "./takeShared.ts";
import { boardConfig, boardFolder, removeBoardFiles, wasRestored } from "./folders.ts";
import { boardLabel } from "./label.ts";
import { createSharedMachines, type MachineBoard } from "./boardMachines.ts";
import { createMirror, takeIn } from "./mirror.ts";
import { startArchived, startWork } from "./runtime.ts";
import { BOARD_DB_FILE, SERVER_DB_FILE } from "./onDisk.ts";
import { openServerStore, type ServerStore } from "./store.ts";
import { boardsBringing, createBoardBringing, type BoardBringing } from "../oldBoards/service.ts";
import type { Boards, BoardScope, ReadableBoard } from "./types.ts";
import { sessionMark } from "../signInConfig.ts";
import { followZone } from "./zone.ts";

// The boards of one server (ADR 0033): which there are, and each one's runtime, which is its context, its app and what it
// does by itself. Only this module opens, starts and stops them.

type BoardContext = AppContext & { db: Db };
/**
 * A server's app as one function. A runner's takes `pairing` for a call of its board's that came over the connection it
 * opened (outward.ts); nothing else does.
 */
export type BoardFetch = (request: Request, env?: unknown, pairing?: MachinePairing) => Response | Promise<Response>;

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
  /** A Cortex's: the instance id of this computer's runner inside it (ADR 0041), when it has one. */
  ownRunner?: () => string | null;
  /** A Cortex's: the id of the credential this computer's runner connects with (services/machines/machineTrust.ts). */
  ownRunnerDevice?: () => string | null;
  /** A Cortex's, in a background service that can put a release in place: how it updates itself (ADR 0057). */
  updateHere?: CortexUpdateHere | null;
  /** How much of the work of this computer's runner is going. */
  workHere?: () => number;
}

export interface BoardHost extends Boards {
  store: ServerStore;
  config: Config;
  failedSignIns: FailureLimit;
  appSignIns: AppSignInCodes;
  cliSignIns: CliSignIns;
  /** The app of the board with this id; null for no such board. */
  fetchOf(id: string): BoardFetch | null;
  /** Whether this is a board's id, that of a deleted one included, rather than its name in an address or nothing. */
  isId(id: string): boolean;
  /** The board a machine's request is for when its address names none: by its credential. Null for any other. */
  boardOfCredential(token: string): string | null;
  /** The board that issued this join code; null when none did. */
  boardOfJoinCode(code: string): string | null;
  first(): BoardRecord | null;
  contexts: () => BoardContext[];
  /** Throws CONFLICT, naming where the server goes, while it moves away: `what` is refused (ADR 0043). */
  refuseWhileLeaving(what: string): void;
  /** A board's view of the server, also for one that isn't open. */
  scope(id: string): BoardScope;
  /** Starts every board's own work, once the server listens on its port. */
  start: () => void;
  close: () => void;
  /** Boards built apart and listed whole, and boards archived to leave as the server moves. */
  moving: MovingBoards;
  /** Moves of a project from one board here to another (ADR 0040). */
  projectMoves: ProjectMoves;
  /** A Cortex's: moves of the whole server to or from another host (ADR 0043). */
  serverMoves: ServerMoves | null;
  /** A Cortex's: boards brought from the old board server's folder, and board files. */
  bringing: BoardBringing | null;
  /** A Cortex's: the backup of every board to one GitHub repository. */
  backup: CortexBackup | null;
  /** A Cortex's: whether a newer version of it is out. */
  updates: UpdateCheck | null;
  /** A Cortex's: its update of itself, where it can. */
  updater: CortexUpdater | null;
  /** Runs commands, and keeps those that wait for the owner's yes (ADR 0061). */
  commands: Commands;
}

/**
 * The boards' side of bringing boards in and of the whole server's move (ADR 0043): a board built apart until it
 * is whole, and one archived to leave.
 */
export interface MovingBoards {
  /** A board that can be read, running or archived; null for one that can't. */
  contextOf(id: string): BoardContext | null;
  /** Where a board on the list keeps its images. */
  attachmentsDirOf(id: string): string;
  /** Where a board being built goes. It isn't on the list, and nothing reads it, until `listStaged`. */
  stage(): { id: string; dbPath: string; attachmentsDir: string; folder: string };
  /** Opens a staged board and closes it again, unlisted: throws what `listStaged` would, before anything is let go. */
  checkStaged(id: string): void;
  /**
   * Puts a staged board on the list and opens it, under a name no board has, held: it answers no request and starts no
   * work until `release`, so nothing is done in a board the bring may take off again. Throws if it can't open, taking it
   * off the list again but keeping its files; throws CONFLICT while the server moves away. `beside`: a board whose name
   * it may take, as it goes once the bring is done (`replaceStarter`).
   */
  listStaged(
    id: string,
    board: { name: string; color: number; archived?: boolean; beside?: string | null },
  ): Promise<ListedBoard>;
  /**
   * The starter board, while it is the only board and nothing was ever done on it: the first board, running, never
   * renamed (`STARTER_FRESH_KEY`), never restored, no task ever numbered (purged ones too), nothing in its logbook and no project but
   * General. Null for any other, or none.
   */
  untouchedStarter(): string | null;
  /**
   * A first-run bring is done: deletes the starter board and its files, so the boards brought (`by`) are all there is
   * and the first of them opens. Only while it is still untouched, every other board is one of `by` and one of them
   * runs: otherwise, or when a machine refuses to drop its store, it stays (`kept`), and a brought board that took its
   * name gets a free one. Looked at again once the machines have dropped theirs, right before it goes.
   */
  replaceStarter(id: string, brought: { by: string[] }): Promise<"deleted" | "kept">;
  /**
   * What boards a bring made have of what every board shares (ADR 0050), inside the write that commits the bring: the
   * settings of the first of them become everyone's when they take the starter board's place (`starter`, its id), or
   * when it is still untouched and nobody has set anything here. Otherwise they add their automations, switched off, and
   * their skills. Sail pauses on every board when it is on, here or on one of them, so nothing starts before the owner has
   * looked: with that write, so a bring that fails leaves it as it was. Returns what tells the boards here, for once
   * that is committed.
   */
  shareSettings(ids: readonly string[], made: { starter: string | null }): () => void;
  /** Whether Sail is on for any board that runs here, and not paused: what a bring would pause. */
  sailState(): BringingSail;
  /** The bring that listed it is done: the board answers and starts. */
  release(id: string): Promise<void>;
  /** Takes a board a bring holds off the list again, and its files: only that bring's, or the next start's undo. */
  unlist(id: string): Promise<void>;
  /** Whether a bring holds the board. */
  held(id: string): boolean;
  /** Removes the files of a staged board, unless it is on the list. */
  dropStaged(id: string): void;
  /**
   * Archives boards to leave this server, even the last one that runs, marked as moving to `to`. Each is checked, and
   * either all are archived, with `commit` written in the same transaction, or none is and it throws CONFLICT naming what
   * is at work. Archived boards are left as they are.
   */
  leaveAll(ids: string[], move: { to: string }, commit: () => void): Promise<void>;
  /** The move is done: the board stays archived, marked as moved to `to`. */
  left(id: string, to: string): void;
  /** The owner finished the move of the whole server: pages open here offer to go where it went. */
  finished(): void;
  /** The move was cancelled: the board runs again as it was. */
  stay(id: string): Promise<void>;
}

const USED_EVERY_MS = 60 * 1000;
/** How often a cloud server looks again for brought boards' folders waiting for their runner. */
const SWEEP_MS = 60 * 1000;
/** How long a runtime that was replaced keeps its database open, for what was still under way to end on a refusal. */
const CLOSE_AFTER_MS = 10 * 1000;
const FIRST_BOARD_NAME = "Main";
/**
 * The starter board's id, set as this version makes it in an empty data dir and taken away by any rename, so a name
 * changed back doesn't undo it. A board without it (made before, or adopted from an older version's data) can't be told
 * never renamed, and a first run's bring keeps it.
 */
const STARTER_FRESH_KEY = "starterBoardFresh";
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
  if (!inMemory) applySwitch(config.homeDir);
  const store = openServerStore(inMemory ? ":memory:" : join(config.homeDir, SERVER_DB_FILE));
  const runtimes = new Map<string, Runtime>();
  /** Boards a bring has listed and not finished (`MovingBoards.listStaged`), and those of one a stop cut short. */
  const held = new Set<string>();
  const priceList = newPriceList();
  const gitLogins = createSharedGitLogins(config, overrides);
  // Counted for the server: with a count for each board, every board would be another round of tries.
  const wrongCodes = createFailureLimit(() => new Date());
  const failedSignIns = createFailureLimit(() => new Date());
  const appSignIns = createAppSignInCodes();
  const cliSignIns = createCliSignIns();
  let started = false;
  // One change to the list at a time: each is a few steps, some of which wait.
  let queue: Promise<unknown> = Promise.resolve();

  /** Every board on the list, those a bring holds too: for names and ids, which they take already. */
  const everyRecord = () => store.boards.all();
  /**
   * The boards there are, to everything but the bring that holds one (`held`): it is on no list, runs nothing, and is
   * found by nothing, so nothing is done in a board the bring may take off again.
   */
  const records = () => everyRecord().filter((b) => !held.has(b.id));
  const recordOf = (id: string): BoardRecord => {
    const record = store.boards.get(id);
    if (!record) throw notFound("Board", id);
    if (held.has(id)) throw new AppError("CONFLICT", `"${record.name}" is being brought in. Try again in a moment.`);
    return record;
  };
  const firstRecord = () => records().find((b) => b.first) ?? null;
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
    config.bucket && !inMemory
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
    // A board that couldn't be opened answers nothing: once every other board was moved away, the one left read-only
    // serves the server's own pages instead.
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
  const sailState = (): BringingSail => {
    if (store.settings.get(SAIL_PAUSED_KEY) === true) return "paused";
    return sailSwitchedOn(store.db) || running().some(({ ctx }) => sailOnRunningBoard(ctx.db)) ? "on" : "off";
  };
  const atWork = (ctx: BoardContext): number => agentsAtWork(ctx.services, new Date());
  const changed = (): void => {
    for (const { ctx } of runtimes.values()) ctx?.bus.publish({ type: "boards.changed" });
  };
  // The devices are the server's, and a page is open at any of its boards, an archived one too.
  store.onDevicesChanged(() => {
    for (const { ctx } of runtimes.values()) ctx?.bus.publish({ type: "devices.changed" });
  });
  const pagePath = (id: string): string => {
    const record = store.boards.get(id);
    return record?.first && record.archivedAt === null ? "" : boardBasePath(id);
  };
  // Of every board, one being brought in too, so that nothing moves the others' pages once it is there.
  const addressNames = () =>
    boardAddressNames(
      everyRecord(),
      store.boards.deleted().map((b) => b.id),
    );
  const pageAddress = (id: string, names = addressNames()): string => {
    const base = pagePath(id);
    return base === "" ? base : boardBasePath(names.get(id) ?? id);
  };

  const machineBoards = (): MachineBoard[] => running().map(({ record, ctx }) => ({ id: record.id, ctx }));
  const machines = createSharedMachines({
    pollers: config.pollers,
    store,
    running: machineBoards,
    boards: () => host,
    // While the whole server moves away (ADR 0043) its boards are archived, and its machines stay connected through
    // them: the move reaches a machine that hosts the new Cortex, or runs the old one again, that way.
    leaving: () =>
      host.serverMoves?.leaving()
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
    asks: true,
    commands: () => host.commands,
    log,
  });

  /** What boards changed for every board, still to be told to the others. */
  const untold: Array<{ from: string | null; change: SharedChange }> = [];
  let telling = false;
  /**
   * Has every other board that is open follow a change of what they share. Following one may change more (an automation
   * that starts from now in each board's projects): that is told after, from here, not from inside the board that follows.
   */
  const tellOthers = (from: string | null, change: SharedChange): void => {
    untold.push({ from, change });
    if (telling) return;
    telling = true;
    try {
      for (let next = untold.shift(); next; next = untold.shift()) {
        for (const record of records()) {
          const ctx = record.id === next.from ? null : runtimes.get(record.id)?.ctx;
          if (!ctx) continue;
          try {
            ctx.services.shared.follow(next.change);
          } catch (error) {
            log.warn(`[boards] ${record.name} couldn't follow a change of the settings: ${messageOf(error)}`);
          }
        }
      }
    } finally {
      telling = false;
    }
  };

  const usedAt = new Map<string, number>();
  const scope = (id: string): BoardScope => ({
    boardId: id,
    basePath: boardBasePath(id),
    pagePath: () => pagePath(id),
    pageAddress: () => pageAddress(id),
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
      const ownName = named && !named.machineNameIsDefault ? named.machineName : null;
      return boardMachineName(ownName ?? CLOUD_MACHINE_NAME, record);
    },
    db: store.db,
    changes: store.changes,
    devices: store.devices,
    connectors: store.connectors,
    passkeys: store.passkeys,
    settings: store.settings,
    sailSettings: store.sailSettings,
    sailCustom: store.sailCustom,
    skills: store.skills,
    secrets: store.secrets,
    write: (fn) => store.write(fn),
    open: () => store.open(),
    devicesChanged: () => store.devicesChanged(),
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
    others: () =>
      running().flatMap(({ record, ctx }) => (record.id === id ? [] : [{ name: record.name, services: ctx.services }])),
    onlyBoard: () => everyRecord().length === 1,
    sharedChanged: (change) => tellOthers(id, change),
    agentsElsewhere: () => running().reduce((sum, b) => (b.record.id === id ? sum : sum + atWork(b.ctx)), 0),
    otherBoardsOn: (machineId, at) => otherBoardsOn(running(), id, machineId, at),
    wrongCodes,
    failedSignIns,
    appSignIns,
    cliSignIns,
    priceList,
    gitLogins,
    machines,
    projectMoves: () => host.projectMoves,
    serverMoves: () => host.serverMoves,
    ownRunner: () => overrides?.cortexOwnRunner?.() ?? deps.ownRunner?.() ?? null,
    ownRunnerDevice: () => overrides?.cortexOwnRunnerDevice?.() ?? deps.ownRunnerDevice?.() ?? null,
    bringing: () => host.bringing,
    backup: () => host.backup,
    updates: () => host.updates,
    updater: () => host.updater,
    commands: () => host.commands,
    used() {
      const now = Date.now();
      if (now - (usedAt.get(id) ?? 0) < USED_EVERY_MS || store.boards.get(id)?.archivedAt !== null) return;
      usedAt.set(id, now);
      // Quietly: no board shows it on a task, and it would have every board read its tasks again.
      store.changes.quietly(() => store.boards.touch(id, new Date(now).toISOString()));
    },
  });

  /** A list of more than one board says where each is, so one whose file is gone isn't started anew as an empty one. */
  const requireFile = (record: BoardRecord, path: string): void => {
    if (inMemory || existsSync(path) || (record.first && everyRecord().length === 1)) return;
    throw new Error(`Its database isn't there: ${path}`);
  };

  const open = (record: BoardRecord): Runtime => {
    const boards = boardConfig(config, record);
    let ctx: BoardContext | null = null;
    try {
      requireFile(record, boards.dbPath);
      ctx = createContext(boards, overrides, scope(record.id));
      // Behind the refusals: whatever writes without asking first is stopped by the database.
      if (record.archivedAt !== null) ctx.db.exec("PRAGMA query_only = ON");
      // Machines added or removed while it was archived, couldn't be opened or wasn't made yet. One held follows them
      // once let go.
      else if (!held.has(record.id)) machines.follow({ id: record.id, ctx });
      const fetch = held.has(record.id)
        ? deps.closedApp(host, { id: record.id, why: `"${record.name}" is being brought in. Try again in a moment.` })
        : deps.app(ctx);
      return { id: record.id, ctx, error: null, fetch, stop: null };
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
    if (!started || !runtime.ctx || runtime.stop || !record || held.has(runtime.id)) return;
    const { ctx } = runtime;
    const work = record.archivedAt === null ? startWork : startArchived;
    if (record.archivedAt === null) host.backup?.opened(record.id);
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
    const end = () => {
      ctx.bus.close();
      ctx.db.close();
    };
    if (!later) return end();
    const close = () => {
      clearTimeout(timer);
      closing.delete(close);
      end();
    };
    const timer = setTimeout(close, CLOSE_AFTER_MS).unref();
    closing.add(close);
  };
  /** Opens a board again as the list now has it. Pages and streams of the runtime before it end. */
  const reopen = (id: string, beforeStart?: (ctx: BoardContext) => void): Runtime => {
    shut(runtimes.get(id), { later: true });
    const runtime = open(store.boards.get(id) ?? recordOf(id));
    runtimes.set(id, runtime);
    if (runtime.ctx) {
      host.projectMoves.holdUnfinished(id);
      beforeStart?.(runtime.ctx);
    }
    start(runtime);
    return runtime;
  };

  const requireFreeName = (name: string, except?: string): void => {
    const taken = everyRecord().find((b) => b.id !== except && b.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new AppError("CONFLICT", `There is a board named "${taken.name}" already`);
  };

  const listed = (record: BoardRecord, names = addressNames()): ListedBoard => {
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
      path: `${pageAddress(record.id, names)}/`,
      moved: record.moved ?? null,
    };
  };

  const inTurn = <T>(work: () => T | Promise<T>): Promise<T> => {
    const result = queue.then(work, work);
    queue = result.catch(() => undefined);
    return result;
  };

  const freeName = (wanted: string, beside: string | null = null): string => {
    const taken = new Set(everyRecord().flatMap((b) => (b.id === beside ? [] : [b.name.toLowerCase()])));
    if (!taken.has(wanted.toLowerCase())) return wanted;
    // "Main 2" taken too becomes "Main 3", not "Main 2 2".
    const base = wanted.replace(/ \d+$/, "").slice(0, 55);
    for (let n = 2; ; n += 1) {
      const name = `${base} ${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
  };
  const countIn = (db: Db, sql: string, ...args: string[]): number => (db.prepare(sql).get(...args) as { n: number }).n;
  /**
   * Nothing was ever done on the board, as far as it keeps: its rows can go (a purged task, a deleted project), so the
   * task numbers it handed out, its logbook and a rename are what say so for good.
   */
  const untouched = (id: string): boolean => {
    const record = store.boards.get(id);
    const runtime = runtimes.get(id);
    const ctx = runtime?.error ? null : runtime?.ctx;
    if (!record?.first || !ctx || held.has(id) || record.archivedAt !== null) return false;
    if (record.name !== FIRST_BOARD_NAME || store.settings.get(STARTER_FRESH_KEY) !== id) return false;
    // A restore puts back tables that may say nothing was done, and keeps the board it replaced beside it, which the
    // deletion would take too: restored once, it was used.
    if (!inMemory && wasRestored(config, record)) return false;
    const general = ctx.services.projects.findGeneral()?.id ?? "";
    return (
      countIn(ctx.db, "SELECT count(*) AS n FROM tasks") === 0 &&
      countIn(ctx.db, "SELECT count(*) AS n FROM counters WHERE name LIKE '%task_number%' AND value > 0") === 0 &&
      countIn(ctx.db, "SELECT count(*) AS n FROM logbook_entries") === 0 &&
      countIn(ctx.db, "SELECT count(*) AS n FROM projects WHERE id != ?", general) === 0
    );
  };
  /** See `MovingBoards.untouchedStarter`. Alone: a board beside it would open in the brought boards' place. */
  const untouchedStarter = (): BoardRecord | null => {
    const record = firstRecord();
    return record && records().length === 1 && untouched(record.id) ? record : null;
  };
  /**
   * Takes a board off the list for good, with its files: what `delete` does once it is allowed. `beforeFiles` runs once
   * it is off the list and closed, before its files go.
   */
  const dropBoard = async (
    record: BoardRecord,
    beforeFiles?: () => Promise<void>,
    /** Asked once the machines have dropped their stores, with nothing awaited after it: false keeps the board. */
    stillGoes?: () => boolean,
  ): Promise<boolean> => {
    const { id } = record;
    // The machines' worktrees of it are checked as these were, and their refusal keeps the board too.
    await machines.dropStores(id);
    // A machine that dropped its store makes it again at the board's next call.
    if (stillGoes && !stillGoes()) return false;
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
    await beforeFiles?.();
    const left = removeBoardFiles(config, record);
    store.boards.setFilesLeft(id, left);
    if (left.length > 0) log.warn(`[boards] some files of ${record.name} are in use and go at the next start`);
    return true;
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
    contextOf: (id) => (held.has(id) ? null : (runtimes.get(id)?.ctx ?? null)),
    attachmentsDirOf: (id) => boardConfig(config, recordOf(id)).attachmentsDir,
    stage() {
      const known = new Set([...everyRecord(), ...store.boards.deleted()].map((b) => b.id));
      let id = newId();
      while (known.has(id) || existsSync(boardFolder(config, stagedRecord(id)))) id = newId();
      const place = boardConfig(config, stagedRecord(id));
      return { id, dbPath: place.dbPath, attachmentsDir: place.attachmentsDir, folder: place.homeDir };
    },
    listStaged: (id, { name, color, archived, beside = null }) =>
      inTurn(() => {
        const there = store.boards.get(id);
        if (there) return listed(there);
        // The move's copy wouldn't have it (ADR 0043); a move doesn't start while a bring is under way.
        refuseWhileLeaving("Boards can't be brought in");
        const now = new Date().toISOString();
        const record: BoardRecord = {
          ...stagedRecord(id),
          name: freeName(name, beside),
          color,
          createdAt: now,
          lastUsedAt: now,
          archivedAt: archived ? now : null,
        };
        held.add(id);
        store.write(() => store.boards.add(record));
        const { error } = reopen(id);
        if (error !== null) {
          store.write(() => store.boards.forget(id));
          shut(runtimes.get(id));
          runtimes.delete(id);
          held.delete(id);
          throw new AppError("INTERNAL", `The new board couldn't be opened: ${error}`);
        }
        logInfo(log, "boards", `brought the board ${record.name}`);
        changed();
        return listed(record);
      }),
    shareSettings(ids, { starter }) {
      const brought = ids
        .flatMap((id) => store.boards.get(id) ?? [])
        .toSorted((a, b) => Number(a.archivedAt !== null) - Number(b.archivedAt !== null));
      const before = sailState();
      let pauses = before !== "off";
      const untouchedId = untouchedStarter()?.id ?? null;
      let first = untouchedId !== null && (untouchedId === starter || !sharedIsSet(store));
      const added = new Set<string>();
      for (const record of brought) {
        const db = openDatabase(boardConfig(config, record).dbPath);
        try {
          // Looked at first: adding what it brought switches some of it off.
          pauses ||= sailOnBoard(db);
          if (first) takeShared(store, db);
          else addShared(store, db, added);
          first = false;
        } finally {
          db.close();
        }
      }
      if (pauses) store.settings.set(SAIL_PAUSED_KEY, true);
      return () =>
        tellOthers(null, {
          ...noSharedChange(),
          settings: true,
          providers: true,
          sail: true,
          skills: true,
          automations: true,
        });
    },
    sailState,
    release: (id) =>
      inTurn(() => {
        if (!held.delete(id) || !store.boards.get(id)) return;
        reopen(id);
        changed();
      }),
    unlist: (id) =>
      inTurn(async () => {
        const record = store.boards.get(id);
        if (!record || !held.has(id)) return;
        // It ran nothing, and machines kept nothing of it: it was never let go.
        await machines.dropStores(id);
        shut(runtimes.get(id));
        runtimes.delete(id);
        store.write(() => store.boards.delete(record, new Date().toISOString()));
        held.delete(id);
        const left = removeBoardFiles(config, record);
        store.boards.setFilesLeft(id, left);
        logInfo(log, "boards", `took ${record.name} off again, as the bring that made it didn't finish`);
        changed();
      }),
    held: (id) => held.has(id),
    untouchedStarter: () => untouchedStarter()?.id ?? null,
    replaceStarter: (id, { by }) =>
      inTurn(async () => {
        const record = store.boards.get(id);
        if (!record) return "deleted" as const;
        const brought = new Set(by);
        const answers = (b: BoardRecord) =>
          b.archivedAt === null && !!runtimes.get(b.id)?.ctx && !runtimes.get(b.id)?.error;
        // Looked at again, and again once the machines let it go: a task made on it meanwhile keeps it.
        const goes = () => {
          const others = records().filter((b) => b.id !== id);
          return untouched(id) && others.length > 0 && others.every((b) => brought.has(b.id)) && others.some(answers);
        };
        const kept = (why: string) => {
          for (const other of records().filter(
            (b) => b.id !== id && b.name.toLowerCase() === record.name.toLowerCase(),
          )) {
            store.write(() => store.boards.update(other.id, { name: freeName(other.name), color: other.color }));
          }
          logInfo(log, "boards", `kept the starter board ${record.name}: ${why}`);
          changed();
          return "kept" as const;
        };
        if (!goes()) return kept("it was used, or the boards brought can't take its place");
        const dropped = await dropBoard(record, undefined, goes).catch((error: unknown) => {
          log.warn(`[boards] couldn't delete the starter board ${record.name}: ${messageOf(error)}`);
          if (!store.boards.get(id)) return true;
          // Closed before the write that would take it off failed: it opens again, to answer as the board it still is.
          if (!runtimes.has(id)) reopen(id);
          return false;
        });
        if (!dropped) return kept("it was used while it was being deleted, or a machine kept its store");
        logInfo(log, "boards", `deleted the starter board ${record.name}, as the boards brought take its place`);
        changed();
        return "deleted" as const;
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
    leaveAll: (ids, { to }, commit) =>
      inTurn(() => {
        const going = ids.flatMap((id) => {
          const record = store.boards.get(id);
          return record && record.archivedAt === null ? [record] : [];
        });
        // Every board's answer before any is changed, with nothing awaited between: work that starts after the check
        // finds its board archived.
        const refusals = going.flatMap((record) => {
          const ctx = runtimes.get(record.id)?.ctx;
          if (!ctx) throw new AppError("CONFLICT", `"${record.name}" can't be opened, so it can't be moved`);
          return moveRefusals(ctx);
        });
        if (refusals.length > 0) throw new AppError("CONFLICT", refusalText(refusals), { refusals });
        const at = new Date().toISOString();
        for (const record of going) runtimes.get(record.id)?.ctx?.integrations.fleetSync.beforeReadOnly();
        store.write(() => {
          for (const record of going) {
            store.boards.setArchived(record.id, at);
            store.boards.setMoved(record.id, { state: "moving", to, at });
          }
          commit();
        });
        for (const record of going) {
          reopen(record.id);
          logInfo(log, "boards", `archived ${record.name} to move it to ${to}`);
        }
        changed();
      }),
    left(id, to) {
      const record = store.boards.get(id);
      if (!record) return;
      store.write(() => store.boards.setMoved(id, { state: "moved", to, at: new Date().toISOString() }));
      changed();
    },
    finished: changed,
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
  };

  /**
   * Refuses turning a board on, or making one, while this host rolls a move back (its committed `rolling-back` row): the
   * old Cortex runs its boards again, and one running here too would take changes it never gets (ADR 0043). Once rolled
   * back, the owner may turn one on knowing so (`restore`).
   */
  const refuseWhileRollingBack = (what: string) => {
    const back = store.serverMoves.all("to").find((move) => move.state === "rolling-back");
    if (!back) return;
    const from = (back.data as { from?: string }).from ?? "the old Cortex";
    throw new AppError("CONFLICT", `${what} while the server rolls back to ${from}. Try again once it has`);
  };

  /** Refuses a change while the server moves away: it wouldn't reach the new host (ADR 0043). */
  const refuseWhileLeaving = (what: string) => {
    refuseWhileRollingBack(what);
    const going = host.serverMoves?.leaving() ? host.serverMoves.sender.goingTo() : null;
    if (!going) return;
    throw new AppError(
      "CONFLICT",
      going.done
        ? `${what}: the server moved to ${going.address}. Use it there`
        : `${what} while the server is moving to ${going.address}. Cancel the move, or roll it back, in Settings first`,
    );
  };

  /**
   * Withdraws approvals on every board on its own: one that can't be written (archived) is swept as it opens again
   * (services/index.ts), as is one a bring holds, and one that fails doesn't stop the rest. Throws the first failure after.
   */
  const sweepTrust = (what: string, sweep: (ctx: AppContext) => void): void => {
    let failed: unknown = null;
    for (const { id, ctx } of runtimes.values()) {
      if (!ctx || held.has(id) || store.boards.get(id)?.archivedAt != null) continue;
      try {
        sweep(ctx);
      } catch (error) {
        log.warn(`[boards] couldn't ${what} on board ${id}: ${messageOf(error)}`);
        failed ??= error;
      }
    }
    if (failed !== null) throw failed;
  };

  const host: BoardHost = {
    moving,
    refuseWhileLeaving: (what) => refuseWhileLeaving(what),
    serverMoves: null,
    bringing: null,
    backup: null,
    updates: null,
    updater: null,
    projectMoves: null as unknown as ProjectMoves,
    commands: null as unknown as Commands,
    store,
    config,
    failedSignIns,
    appSignIns,
    cliSignIns,
    scope,
    defaultId,
    first: firstRecord,
    firstId: () => firstRecord()?.id ?? null,
    serverMovedTo() {
      if (store.boards.all().some((board) => board.archivedAt === null)) return null;
      const last = store.serverMoves
        .all("from")
        .find(({ state }) => !["failed", "cancelled", "rolled-back"].includes(state));
      return last?.state === "done" ? ((last.data as { address?: string }).address ?? null) : null;
    },
    list: () => {
      const names = addressNames();
      return records().map((record) => listed(record, names));
    },
    atAddress(named) {
      if (store.boards.get(named)) return named;
      const name = named.toLowerCase();
      return [...addressNames()].find(([, theirs]) => theirs === name)?.[0] ?? null;
    },
    all: () =>
      records().map(({ id, name, archivedAt, moved }) => {
        const error = runtimes.get(id)?.error ?? null;
        const state = archivedAt !== null ? "archived" : error === null ? "open" : "failed";
        return { id, name, error, state, moved: moved ?? null };
      }),
    contexts: () => [...runtimes.values()].flatMap(({ id, ctx }) => (ctx && !held.has(id) ? [ctx] : [])),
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
    isId: (id) => store.boards.get(id) !== null || store.boards.deleted().some((b) => b.id === id),
    // One whose board is archived works for the others (ADR 0038).
    boardOfCredential: (token) => {
      const boardId = store.devices.get(token.split(".")[0]!)?.boardId;
      return running().some(({ record }) => record.id === boardId) ? (boardId ?? null) : null;
    },
    boardOfJoinCode: (code) => running().find(({ ctx }) => ctx.services.joinCodes.issued(code))?.record.id ?? null,

    create: ({ name, color }) =>
      inTurn(() => {
        refuseWhileLeaving("A board can't be made");
        requireFreeName(name);
        const known = new Set([...everyRecord(), ...store.boards.deleted()].map((b) => b.id));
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
          openDatabase(boardConfig(config, record).dbPath).close();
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
      store.write(() => {
        store.boards.update(id, { name, color: input.color ?? record.color });
        // Named again, even back to its own name, it was used: a first run's bring keeps it (`untouchedStarter`).
        if (name !== record.name && store.settings.get(STARTER_FRESH_KEY) === id)
          store.settings.delete(STARTER_FRESH_KEY);
      });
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
        ctx?.integrations.fleetSync.beforeReadOnly();
        store.write(() => store.boards.setArchived(id, new Date().toISOString()));
        reopen(id);
        logInfo(log, "boards", `archived ${record.name}`);
        changed();
        return listed(recordOf(id));
      }),

    restore: (id) =>
      inTurn(() => {
        const record = recordOf(id);
        // It would run here while the copy runs there, each with changes the other never gets. A week after Finish
        // the owner may turn a moved board back on, knowing so (Sail pauses).
        refuseWhileRollingBack(`"${record.name}" can't be turned on`);
        if (host.serverMoves?.sender.goingTo()?.done === false)
          refuseWhileLeaving(`"${record.name}" can't be turned on`);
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
        await dropBoard(record, async () => {
          // By git, so that their repositories don't keep the branches for folders that are gone. The branches stay.
          for (const path of worktrees) {
            await removeWorktree(runGit, path, { branchPrefixes: [] }).catch((error: unknown) =>
              log.warn(`[boards] git still lists the worktree ${path}: ${messageOf(error)}`),
            );
          }
        });
        logInfo(log, "boards", `deleted ${record.name}`);
        changed();
      }),

    machines: () => {
      // running() leaves out a board being brought in (held), and so does the rest.
      const live = running().map(({ record, ctx }) => ({ id: record.id, ctx }));
      const rest = [...runtimes.values()].flatMap(({ id, ctx }) =>
        ctx && !held.has(id) && !live.some((b) => b.id === id) ? [{ id, ctx }] : [],
      );
      return serverMachines(
        [...live, ...rest].map(
          ({ id, ctx }) =>
            new Map(
              [...machinesByDevice(ctx.integrations)].map(([device, machine]) => [device, { ...machine, board: id }]),
            ),
        ),
        (device) => machines.connections.connected(device),
      );
    },
    credentialRevoked: (deviceId) => {
      // Its connections end on every board; its approvals are withdrawn as a lowered level's are.
      for (const { ctx } of runtimes.values()) ctx?.integrations.fleet.credentialRevoked(deviceId);
      sweepTrust("withdraw a revoked machine's approvals", (ctx) =>
        ctx.services.approvals.trustWithdrawn(deviceId, "ask", "revoked"),
      );
    },
    trustLowered: () =>
      sweepTrust("withdraw a machine's lowered trust", (ctx) => ctx.services.approvals.recheckTrust()),

    start() {
      started = true;
      for (const runtime of runtimes.values()) start(runtime);
      if (config.pollers) {
        copies?.start();
        host.backup?.start();
        host.updates?.start();
        host.updater?.start();
      }
      host.serverMoves?.start();
      const bringing = host.bringing;
      if (bringing) {
        // A bring a stop cut short: its boards opened held, and go again. One that can't stays held, and says why.
        void bringing.undoBroken().catch((error: unknown) => log.warn(`[boards] ${messageOf(error)}`));
        const notice = bringing.notice();
        if (notice) log.warn(`[boards] ${notice}`);
        const sweep = () => void bringing.sweep().catch((error: unknown) => log.warn(`[boards] ${messageOf(error)}`));
        sweep();
        sweepTimer = setInterval(sweep, SWEEP_MS).unref();
      }
    },
    close() {
      host.commands.close();
      host.serverMoves?.close();
      host.backup?.stop();
      host.updates?.stop();
      host.updater?.stop();
      clearInterval(sweepTimer);
      copies?.stop();
      mirror.flush();
      for (const close of closing) close();
      for (const runtime of runtimes.values()) shut(runtime);
      machines.connections.close();
      mirror.stop();
      store.close();
    },
  };

  const now = () => overrides?.now?.() ?? new Date();
  let sweepTimer: NodeJS.Timeout | undefined;
  host.serverMoves = createServerMoves(host, {
    log,
    now,
    ...(overrides?.moveFetch ? { fetch: overrides.moveFetch } : {}),
    ...(overrides?.serverMoveTiming ? { timing: overrides.serverMoveTiming } : {}),
    ownRunner: () => overrides?.cortexOwnRunner?.() ?? deps.ownRunner?.() ?? null,
  });
  host.bringing = createBoardBringing(host, {
    log,
    now,
    runGit: overrides?.runGit ?? defaultRunGit,
    ownRunner: () => overrides?.cortexOwnRunner?.() ?? deps.ownRunner?.() ?? null,
    ...(overrides?.bringCrash ? { crash: overrides.bringCrash } : {}),
    ...(overrides?.freeSpace ? { freeSpace: overrides.freeSpace } : {}),
  });
  if (config.role === "cortex") {
    host.backup = createCortexBackup(host, {
      log,
      now,
      runGit: overrides?.backupGit ?? defaultRunGit,
      ...(overrides?.backupSsh ? { ssh: overrides.backupSsh } : {}),
      fetch: overrides?.backupFetch ?? fetch,
    });
    host.updates = createUpdateCheck({
      config,
      wanted: () => store.settings.get("checkForUpdates") !== false,
      fetch: overrides?.updateFetch ?? fetch,
      now,
      log,
      ...(overrides?.appVersion ? { version: overrides.appVersion } : {}),
    });
    const ownMachine = (): string | null => {
      const instanceId = deps.ownRunner?.();
      return instanceId ? (store.machines.byInstance(instanceId)?.id ?? null) : null;
    };
    host.updater = createCortexUpdater({
      here: deps.updateHere ?? null,
      hold: (on) => machines.holdForUpdate(on ? ownMachine() : null),
      running: () => {
        const boards = host.readable().filter((board) => !board.archived);
        const lines = boards.flatMap((b) => workOn(b.ctx, ownMachine(), boards.length > 1 ? b.name : null));
        // What no board shows as a run: a look at a folder, a provider asked for its models.
        // One on its way there counts too: that computer doesn't know of it yet.
        const machine = ownMachine();
        const going = boards.map((b) => (machine ? b.ctx.integrations.remoteWork.tasklessNow(machine) : 0));
        const others = Math.max(
          (deps.workHere?.() ?? 0) - lines.length,
          going.reduce((sum, n) => sum + n, 0),
        );
        return others > 0 ? [...lines, `${others} other short ${others === 1 ? "job" : "jobs"}`] : lines;
      },
      refusal: () =>
        host.serverMoves?.underWay() || host.serverMoves?.leaving() || host.serverMoves?.receiver.waiting()
          ? { why: "The server is moving to or from another host. Finish that first.", passes: false }
          : host.bringing?.underWay()
            ? { why: "Boards are being brought in. Wait until that has finished.", passes: true }
            : null,
      tell: ({ from, to, why, cameBack, dataLeft, at }) => {
        const board = host.readable().find((b) => b.id === host.defaultId());
        if (!board || board.archived) return false;
        try {
          board.ctx.services.notifications.notify({
            kind: "cortex_update",
            title: `Cortex is still on ${from}`,
            body:
              `The update to ${to} didn't work: ${why}. ` +
              (!cameBack
                ? "Nothing has changed."
                : dataLeft
                  ? `${from} is back, but not your data from before the update.`
                  : `${from} and your data from before the update are back.`),
            dedupeKey: `cortex_update:${to}:${at}`,
          });
          return true;
        } catch (error) {
          log.warn(`[update] couldn't tell ${board.name} about the update that failed: ${messageOf(error)}`);
          return false;
        }
      },
      ...(overrides?.appVersion ? { version: overrides.appVersion } : {}),
      now,
      log,
    });
  }
  host.projectMoves = createProjectMoves(host, {
    log,
    ...(overrides?.projectMoveCrash ? { crash: overrides.projectMoveCrash } : {}),
    ...(overrides?.projectMoveSettleMs !== undefined ? { settleWithinMs: overrides.projectMoveSettleMs } : {}),
  });

  host.commands = createCommands({ store, boards: host, now, log });

  try {
    prepare();
    // Before any board starts its work: a project a stopped move left on two boards, or half on one, is settled.
    host.projectMoves.recover();
  } catch (error) {
    for (const runtime of runtimes.values()) shut(runtime);
    mirror.stop();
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
    if (!first && (everyRecord().length === 0 || (!inMemory && !deletedStays && existsSync(config.dbPath)))) {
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
    // Those signed in at the update, or taken in from an older version: their cookies are from the setup until now.
    if (config.signIn) store.write(() => store.devices.markSessions(sessionMark(config.signIn!)));
    // Before any board is opened: they read the local time of dates from then on.
    const zone = storedTimeZone(store);
    if (zone) applyTimeZone(zone);
    // Those of a bring a stop cut short open held, and `start` takes them off again before anything else.
    for (const id of boardsBringing(store)) held.add(id);
    // Before any board is opened: they read their settings from the server's database. The first board leads the list.
    cutOver(
      store,
      inMemory ? [] : records().map((b) => ({ name: b.name, dbPath: boardConfig(config, b).dbPath })),
      log,
    );
    if (!inMemory && config.role === "cortex") {
      const places = everyRecord().map((record) => {
        const { dbPath, homeDir } = boardConfig(config, record);
        return { id: record.id, first: record.first, name: record.name, dbPath, clone: join(homeDir, "backup") };
      });
      const cookieSecret = config.signIn?.cookieSecret ?? null;
      takeOverBackups(store, places, { homeDir: config.homeDir, cookieSecret, now, log });
    }
    for (const record of everyRecord()) runtimes.set(record.id, open(record));
    // No board left running happens only by a move of the server (ADR 0043): it starts, to show where they went, and with every
    // board that opens moved away, one that doesn't stays where it was.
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
    // Nothing there yet: the starter board is made now, which a first run's bring may replace (`untouchedStarter`).
    const fresh = inMemory || !existsSync(config.dbPath);
    const db = inMemory ? null : openDatabase(config.dbPath);
    try {
      const taken = new Set(everyRecord().map((b) => b.name.toLowerCase()));
      const record: BoardRecord = {
        id: newId(),
        name: taken.has(FIRST_BOARD_NAME.toLowerCase())
          ? `${FIRST_BOARD_NAME} ${everyRecord().length + 1}`
          : FIRST_BOARD_NAME,
        color: nextHue(everyRecord().map((b) => b.color)),
        createdAt: db ? madeAt(db) : new Date().toISOString(),
        lastUsedAt: null,
        archivedAt: null,
        first: true,
      };
      store.write(() => {
        store.boards.add(record);
        if (fresh && record.name === FIRST_BOARD_NAME) store.settings.set(STARTER_FRESH_KEY, record.id);
      });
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
