import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  agreedTo,
  backupFailure,
  backupFolderName,
  githubRepositoryOf,
  machineNameFrom,
  openTo,
  type Backups,
  type BoardDump,
  type BucketStatus,
  type ConnectBackupInput,
  type DeployKey,
  type DeployKeyCheck,
  type OpenRepository,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { BoardHost } from "../boards/host.ts";
import type { BoardSummary, ReadableBoard } from "../boards/types.ts";
import { AppError } from "../errors.ts";
import { commitMessage, createBackupClone, type RunGit } from "../integrations/backup/backup.ts";
import { createBackupKeys, isPublic, keysUrlOf, remoteOf, urlOf } from "../integrations/backup/githubKeys.ts";
import { messageOf, type Logger } from "../integrations/util.ts";
import { createServerSecretsService } from "../services/access/secrets.ts";
import { MACHINE_INFO_FILE, writeDumpDirInPieces } from "../services/backup/files.ts";
import { writeRepoIndex } from "../services/backup/repo.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { createRestoring, type Restoring } from "./restore.ts";
import { CLONE_FOLDER, CLONE_ID_FILE, NO_BACKUP, patchBackupState, readBackupState, SAVED_BY_FILE } from "./state.ts";
import { letGoOfClone } from "./unpushed.ts";
import { track } from "../integrations/loopMonitor.ts";

// Cortex's one backup, of all its boards, to a GitHub repository of its owner's (docs/features/backup.md, ADR 0052): every
// board into a folder of its own, in one commit, every hour. The clone it commits in is the server's own.

/** What a Cortex that isn't on its owner's computer is called: its host name is a container's random one. */
export const CLOUD_MACHINE_NAME = "cortex";
const BACKUP_EVERY_MS = 60 * 60_000;
/** How often the scheduler looks whether a backup is due. */
const TICK_MS = 60_000;
/** Delay before the first backup after startup, so it doesn't compete with boot. */
const STARTUP_DELAY_MS = 15_000;
/** How long the backup fails before the owner is told: a laptop is offline for an evening all the time. */
const TELL_AFTER_MS = 24 * 60 * 60_000;
/** The dedupe keys of that notice. */
const FAILING_NOTICE = "backup_notice:failing:";
/** The dedupe keys of the one that says where backups were kept that GitHub doesn't have. */
const KEPT_NOTICE = "backup_notice:kept:";

export interface CortexBackup extends Restoring {
  view(): Backups;
  /** Whether anything is backed up at all: to a repository, or a cloud server's bucket. Cheap, unlike `view`. */
  keeps(): boolean;
  /**
   * Backs up now, joining a run in progress. A failure is recorded in the status, not thrown. `evenIf` is what the owner
   * goes on with when the backup is held.
   */
  run(evenIf?: OpenRepository | null): Promise<Backups>;
  /** Makes the next key for a repository, or returns the one that waits to be used there. */
  deployKey(repository: string): DeployKey;
  /** The key made last, while it waits to be used; null when there is none. */
  waitingKey(): DeployKey | null;
  /** Whether the next key can push to its repository. */
  check(): Promise<DeployKeyCheck>;
  /**
   * Backs up with the next key from now on, starting now. Refuses a key that can't push, and a repository that isn't
   * private as far as its owner was told.
   */
  connect(input: ConnectBackupInput): Promise<Backups>;
  /** Stops backing up, and forgets the keys and the clone, but for backups only that has. What is on GitHub stays. */
  disconnect(): Promise<void>;
  /** Brings a board's inbox up to date with the backup, as it opens: closed or archived, it heard of nothing. */
  opened(id: string): void;
  start(): void;
  stop(): void;
}

export function createCortexBackup(
  host: BoardHost,
  deps: { log: Logger; now: () => Date; runGit: RunGit; ssh?: string; fetch: typeof fetch },
): CortexBackup {
  const { store, config } = host;
  const { log, now } = deps;
  const keys = createBackupKeys({
    secrets: createServerSecretsService({ server: store, now }, config.signIn?.cookieSecret ?? null),
    runGit: deps.runGit,
    ...(deps.ssh ? { ssh: deps.ssh } : {}),
  });
  const clone = createBackupClone({ dir: join(config.homeDir, CLONE_FOLDER), runGit: keys.git, log });
  const state = () => readBackupState(store) ?? NO_BACKUP;
  const patch = (change: Parameters<typeof patchBackupState>[1]) => patchBackupState(store, change);

  /** When the last run since the server started ended. */
  let lastRunAt: string | null = null;
  let inFlight: Promise<void> | null = null;
  const timers: NodeJS.Timeout[] = [];
  let publicNow: { repository: string; value: boolean | null } | null = null;

  const askPublic = async (repository: string) => {
    const value = await isPublic(repository, deps.fetch);
    // An answer that says nothing doesn't take back one that did.
    if (value !== null || publicNow?.repository !== repository) publicNow = { repository, value };
    return value;
  };

  /** The boards that are backed up: all of them, but none that a move of the server took elsewhere. */
  const boards = (): BoardSummary[] => host.all().filter((board) => !board.moved);

  /**
   * This computer's name, which says who saved a backup: kept from the first one on, as some host names change with the
   * network, and with the clone, which stays behind when the server moves to another computer.
   */
  const computer = (): string => {
    const kept = join(clone.dir, SAVED_BY_FILE);
    if (existsSync(kept)) return readFileSync(kept, "utf8");
    const name = config.signIn?.provider.kind === "local" ? machineNameFrom(hostname()) : CLOUD_MACHINE_NAME;
    writeFileSync(kept, name);
    return name;
  };

  /** Each board's folder, on GitHub or still on its way there. */
  const foldersNow = (): Record<string, string> => ({ ...state().folders, ...state().unpushed });

  /** What was last written of each board, and the folder as git then had it: while both are the same it needn't be again. */
  const lastWritten = new WeakMap<AppContext, { stamp: string; folder: string; tree: string }>();

  /** A board as it was read, to write into its folder. */
  interface ReadBoard {
    board: BoardSummary;
    ctx: AppContext;
    dump: BoardDump;
    /** Another one once anything that is written of it changed; null when that can't be told. */
    stamp: string | null;
  }

  /** Reads a board as it is at the call, however long that takes: every hour, changed or not, which tells one that can't be. */
  const readBoard = async (board: BoardSummary): Promise<ReadBoard> => {
    const ctx = host.moving.contextOf(board.id);
    if (!ctx) throw new Error(board.error ?? "It can't be opened");
    const about = {
      name: board.name,
      color: store.boards.get(board.id)!.color,
      archived: board.state === "archived",
    };
    const machineName = computer();
    const changes = ctx.services.backup.changes();
    const dump = await ctx.services.backup.dumpInPieces();
    dump.manifest = {
      ...dump.manifest,
      instanceId: ctx.instanceId,
      machineName,
      board: { ...about, tasks: dump.tasks.filter((bundle) => bundle.task.deleted_at == null).length },
    };
    return { board, ctx, dump, stamp: changes && JSON.stringify([changes, about, machineName]) };
  };

  /**
   * Writes a board into its folder: the one that is its own by the manifest, else a new one with its name. Leaves it alone
   * when it has the board as it is, by what git has in it: `trees`, null once this run may have written there. Says
   * whether all of the board is there now.
   */
  const writeBoard = async (
    { board, ctx, dump, stamp }: ReadBoard,
    trees: ReadonlyMap<string, string> | null,
    claimed: Set<string>,
    using: (folder: string) => void,
  ): Promise<boolean> => {
    const free = clone.folders().filter((f) => !claimed.has(f.folder));
    const before = foldersNow()[board.id]?.toLowerCase();
    const own =
      free.find((f) => f.folder.toLowerCase() === before && (f.instanceId ?? ctx.instanceId) === ctx.instanceId) ??
      free.find((f) => f.instanceId === ctx.instanceId);
    const folder = own?.folder ?? backupFolderName(board, [...clone.names(), ...claimed]);
    claimed.add(folder);
    using(folder);
    const last = lastWritten.get(ctx);
    if (last && last.stamp === stamp && last.folder === folder && trees?.get(folder) === last.tree) return true;
    const path = join(clone.dir, folder);
    const { missing } = await writeDumpDirInPieces(path, dump, host.moving.attachmentsDirOf(board.id));
    // What tasks moved between machines by, until that went.
    rmSync(join(path, MACHINE_INFO_FILE), { force: true });
    return missing === 0;
  };

  /**
   * The empty board a new Cortex starts with, beside others' folders: it makes way for those brought back (`bringSaved`), so
   * it takes none. Once anything is set on Cortex it is backed up like any other, as nothing else would hold that.
   */
  const leftOut = (): string | null => {
    const starter = clone.folders().length > 0 ? host.moving.untouchedStarter() : null;
    if (!starter || foldersNow()[starter]) return null;
    try {
      return isAsNew(host.moving.contextOf(starter)!.services.backup.dump()) ? starter : null;
    } catch {
      // The run says that it can't be read.
      return null;
    }
  };

  /**
   * Writes every board, each on its own: one that can't be read keeps its last backup, and the rest go on. Returns the
   * folders `written`, by board, those of boards that failed `halfway`, which may hold half of one, and what `remember`s
   * the rest once they are committed.
   */
  const writeBoards = async (): Promise<{
    written: Record<string, string>;
    halfway: string[];
    remember: () => Promise<void>;
  }> => {
    const trees = await clone.trees();
    const whole = new Map<string, { ctx: AppContext; stamp: string }>();
    /** The folder of each board that failed, to put back; null while it had none yet. */
    const failed = new Map<string, string | null>();
    const written: Record<string, string> = {};
    const { unread: before } = state();
    const unread: typeof before = {};
    const claimed = new Set<string>();

    /**
     * Reads boards, all as they are at the call, and writes each. Once more, one goes into the folder it had. One that
     * failed is put back.
     */
    const save = async (ids: Iterable<string>): Promise<void> => {
      const listed = boards().filter(({ id }) => [...ids].includes(id));
      const reads = listed.map((board) => ({ board, read: readBoard(board) }));
      // Each is waited for in turn below, and one that failed before its turn isn't unhandled.
      for (const { read } of reads) read.catch(() => {});
      for (const { board: listing, read } of reads) {
        const { id, name } = listing;
        const earlier = written[id] ?? failed.get(id);
        if (earlier) claimed.delete(earlier);
        let used: string | null = null;
        whole.delete(id);
        try {
          const board = await read;
          const all = await writeBoard(board, earlier ? null : trees, claimed, (folder) => (used = folder));
          written[id] = used!;
          if (all && board.stamp) whole.set(id, { ctx: board.ctx, stamp: board.stamp });
          failed.delete(id);
          delete unread[id];
        } catch (error) {
          const why = messageOf(error);
          log.warn(`[backup] couldn't back up ${name}: ${why}`);
          unread[id] = { since: before[id]?.since ?? now().toISOString(), error: why };
          if (earlier) claimed.add(earlier);
          failed.set(id, used ?? earlier ?? null);
          delete written[id];
        }
      }
      for (const { board } of reads) await putBack(board.id);
    };
    const putBack = async (id: string): Promise<void> => {
      const folder = failed.get(id);
      if (folder) await clone.discard(folder);
    };

    const { projectMoves } = store;
    const seen = new Set(projectMoves.done().map((move) => move.id));
    const starter = leftOut();
    const ids = new Set(boards().flatMap(({ id }) => (id === starter ? [] : [id])));
    // One at a time, as each is in memory whole.
    for (const id of ids) await save([id]);
    // A project that moved meanwhile may be in the folders of both its boards, or of neither. They are read again
    // together, so that both are of one moment.
    for (;;) {
      const moves = projectMoves.done().filter((move) => !seen.has(move.id));
      if (moves.length === 0) break;
      const sides = new Set(moves.flatMap((move) => [move.fromBoard, move.toBoard]));
      for (const { id } of moves) seen.add(id);
      for (const id of sides) ids.add(id);
      await save(sides);
    }
    patch({ unread });
    const errors = Object.values(unread);
    if (errors.length > 0 && errors.length === ids.size) throw new Error(`No board can be read: ${errors[0]!.error}`);
    const remember = async () => {
      const committed = await clone.trees();
      for (const [id, { ctx, stamp }] of whole) {
        const folder = written[id]!;
        const tree = committed.get(folder);
        if (tree) lastWritten.set(ctx, { stamp, folder, tree });
      }
    };
    return { written, halfway: [...failed.values()].filter((folder) => folder !== null), remember };
  };

  /** What the board's manifest calls it, also while the board can't be opened. */
  const instanceOf = (id: string): string | undefined => host.moving.contextOf(id)?.instanceId ?? state().instances[id];

  /**
   * Notes which boards are on GitHub now that a push worked. One that wasn't `written` this time is there when the commit
   * pushed has a folder of its own: an earlier one may have been set aside, or taken off GitHub, and the folder of that name
   * be another server's.
   */
  const pushed = async (written: Record<string, string>): Promise<void> => {
    const { folders: before, unpushed } = state();
    const folders = { ...written };
    for (const id of new Set([...Object.keys(before), ...Object.keys(unpushed)])) {
      const instance = instanceOf(id);
      if (id in folders || !instance) continue;
      for (const folder of [unpushed[id], before[id]]) {
        if (!folder || !(await clone.hasCommitted(folder, instance))) continue;
        folders[id] = folder;
        break;
      }
    }
    patch({ folders, unpushed: {} });
  };

  /**
   * Forgets the clone, as the backup goes somewhere else from now on, or nowhere. Backups in it that GitHub doesn't have are
   * kept beside it, and the owner is told where. `gone` when the repository lost what it had.
   */
  const dropClone = (repository: string | null, { gone = false } = {}): void => {
    const name = [repository?.replace("/", "-") ?? "backup", now().toISOString().slice(0, 10)].join("-");
    const kept = letGoOfClone(clone.dir, { homeDir: config.homeDir, name, gone });
    if (!kept) return;
    log.warn(`[backup] some backups never got to GitHub, or aren't there any more: they are kept in ${kept}`);
    const all = host.readable().filter((board) => !board.archived);
    const board = all.find(({ id }) => id === host.defaultId()) ?? all[0];
    try {
      board?.ctx.services.notifications.notify({
        kind: "backup_notice",
        title: "Some backups aren't on GitHub",
        body: `${repository ?? "The repository"} doesn't have all of them. They are kept in ${kept}, where Cortex runs. Delete that folder once you don't need it.`,
        dedupeKey: `${KEPT_NOTICE}${kept}:${now().toISOString()}`,
      });
    } catch (cause) {
      log.warn(`[backup] couldn't tell ${board!.name} about the backups that are kept: ${messageOf(cause)}`);
    }
  };

  /**
   * Whether the clone is this backup's own. Nothing may be read from one that isn't, nor pushed: it can have another
   * repository's boards and history, or what was since deleted with a repository of the same name.
   */
  const isOwn = async (repository: string): Promise<boolean> => {
    if (!clone.exists()) return false;
    const file = join(clone.dir, CLONE_ID_FILE);
    const id = existsSync(file) ? readFileSync(file, "utf8") : null;
    return id === state().cloneId && (await clone.repository())?.toLowerCase() === repository.toLowerCase();
  };

  /** Gets the clone ready for a run, a new one when the one there isn't this backup's. */
  const prepareClone = async (repository: string): Promise<void> => {
    if (clone.exists() && !(await isOwn(repository))) dropClone(await clone.repository());
    await clone.prepare(remoteOf(repository));
    const file = join(clone.dir, CLONE_ID_FILE);
    if (existsSync(file)) return;
    const cloneId = randomUUID();
    patch({ cloneId });
    writeFileSync(file, cloneId);
  };

  /** Tells a board's inbox once the backup has failed for a day, and takes that back when it works again. */
  const tellBoard = ({ archived, ctx, name }: ReadableBoard): void => {
    if (archived) return;
    const { failing, lastSuccessAt, folders, toConfirm } = state();
    const { notifications } = ctx.services;
    // One taken over from a board has backups there already, though not when the last one was.
    const saved = Object.keys(folders).length > 0;
    const day = (at: string) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
    try {
      const key = FAILING_NOTICE + (failing?.since ?? "");
      // Whatever it was told of is over, also when it fails again since.
      if (!failing || !notifications.has(key)) notifications.resolve({ keyPrefix: FAILING_NOTICE });
      if (!failing || now().getTime() - Date.parse(failing.since) < TELL_AFTER_MS) return;
      notifications.notify({
        kind: "backup_notice",
        title: "Your boards aren't being backed up",
        body:
          `The backup to GitHub ${toConfirm?.asks ? "has been paused" : "has failed"} since ${day(failing.since)}. ${backupFailure(failing.error)}` +
          (lastSuccessAt ? ` The last good one is from ${day(lastSuccessAt)}.` : saved ? "" : " None has worked yet."),
        dedupeKey: key,
      });
    } catch (cause) {
      log.warn(`[backup] couldn't tell ${name} about the backup: ${messageOf(cause)}`);
    }
  };
  const tell = (): void => {
    for (const board of host.readable()) tellBoard(board);
  };

  /**
   * What the owner has to go on with before anything is sent to a repository that became every board's at the update; null
   * when it may be. The same rule as `connect`'s, asked at each run until it is settled.
   */
  const askFirst = async (repository: string): Promise<OpenRepository | null> => {
    if (!state().toConfirm) return null;
    const said = await askPublic(repository);
    // As it is now: they may have answered while GitHub was asked.
    const { toConfirm } = state();
    if (!toConfirm) return null;
    // Once known to be public it stays that until GitHub says that it is private, whatever is agreed to meanwhile.
    const isOpen = said ?? (toConfirm.asks === "public" ? true : null);
    const asks = agreedTo(toConfirm.evenIf, isOpen) ? null : openTo(isOpen);
    // An answer that didn't cover this one is over.
    patch({ toConfirm: isOpen === false ? null : { asks, evenIf: asks ? null : toConfirm.evenIf } });
    return asks;
  };

  /** Writes every board into the clone and pushes it. Returns what went wrong, or null. */
  const saveAll = async (repository: string): Promise<string | null> => {
    let error: string | null = null;
    try {
      await prepareClone(repository);
      // Offline, the run still commits here; the next one pushes it.
      error = await clone.pull();
      await clone.moveFlat(() => backupFolderName({ id: "old-board", name: "Old board" }, clone.names()));
      const { written, halfway, remember } = await writeBoards();
      writeRepoIndex(clone.dir);
      await clone.commitAll(commitMessage, halfway);
      await remember();
      const { unpushed, instances } = state();
      const owners = Object.keys(written).flatMap((id) => {
        const instance = instanceOf(id);
        return instance ? [[id, instance]] : [];
      });
      patch({
        unpushed: { ...unpushed, ...written },
        instances: { ...instances, ...Object.fromEntries(owners) },
      });
      if (error === null) {
        await clone.push();
        await pushed(written);
      }
    } catch (cause) {
      error ??= messageOf(cause);
    }
    return error;
  };

  const runOnce = async (repository: string): Promise<void> => {
    const asks = await askFirst(repository);
    if (state().repository !== repository) return;
    const error = asks ? heldLine(repository, asks) : await saveAll(repository);
    // Disconnected, or connected to another one, while it ran: how it went is about neither.
    if (state().repository !== repository) return;
    const at = now().toISOString();
    lastRunAt = at;
    if (error === null) patch({ lastSuccessAt: at, failing: null, toConfirm: null });
    else {
      log.warn(`[backup] ${error}`);
      patch({ failing: { since: state().failing?.since ?? at, error } });
    }
    tell();
    if (!asks) void askPublic(repository);
  };

  /** One at a time; a second one asked for joins the first. */
  const backUp = (): Promise<void> => {
    const { repository } = state();
    if (!repository) throw new AppError("CONFLICT", "Connect a repository on GitHub first");
    inFlight ??= runOnce(repository).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const tick = () => {
    if (inFlight || !state().repository || host.serverMoves?.leaving() || boards().length === 0) return;
    if (lastRunAt && now().getTime() - Date.parse(lastRunAt) < BACKUP_EVERY_MS) return;
    void track("backup to GitHub", backUp);
  };

  /** A key as its owner is shown it: never the private half. */
  const shownKey = ({ repository, publicKey }: { repository: string; publicKey: string }): DeployKey => ({
    repository,
    publicKey,
    keysUrl: keysUrlOf(repository),
  });
  const nextKey = () => {
    const key = keys.next();
    if (!key) throw new AppError("CONFLICT", "There is no new key to check: choose the repository again");
    return key;
  };
  const check = async (): Promise<DeployKeyCheck> => {
    const { repository } = nextKey();
    const [tried, isOpen] = await Promise.all([keys.tryNext(repository), askPublic(repository)]);
    return { ...tried, public: isOpen };
  };

  const view = (): Backups => {
    const { repository, lastSuccessAt, failing, unread, folders, toConfirm } = state();
    const all = boards();
    const saved = all.filter(({ id }) => id in folders);
    const starter = repository ? leftOut() : null;
    return {
      bucket: bucketOf(host),
      repository: repository
        ? {
            name: repository,
            url: urlOf(repository),
            keysUrl: keysUrlOf(repository),
            keyReadable: keys.inUse() !== null,
            public: publicNow?.repository === repository ? publicNow.value : null,
            held: toConfirm?.asks ?? null,
          }
        : null,
      status: {
        running: inFlight !== null,
        lastRunAt,
        lastSuccessAt,
        lastError: failing?.error ?? null,
        failingSince: failing?.since ?? null,
      },
      unread: all.flatMap(({ id, name }) => (unread[id] ? [{ id, name, ...unread[id], saved: id in folders }] : [])),
      boards: repository ? saved.length : all.length,
      waiting: repository ? all.filter(({ id }) => !(id in folders) && !(id in unread) && id !== starter).length : 0,
      starter: host.moving.untouchedStarter() !== null,
    };
  };

  const noFolders = { folders: {}, unpushed: {} };
  const forgetRuns = { toConfirm: null, lastSuccessAt: null, failing: null, unread: {}, ...noFolders };

  return {
    ...createRestoring(host, {
      clone,
      log,
      now,
      /** The repository, with a clone of it there to read: a server that just moved has none yet. */
      async ready() {
        const { repository } = state();
        if (!repository) throw new AppError("CONFLICT", "Connect a repository on GitHub first");
        if (!(await isOwn(repository))) await backUp();
        if (!(await isOwn(repository))) throw new AppError("CONFLICT", backupFailure(state().failing?.error ?? ""));
        return repository;
      },
    }),
    view,
    keeps: () => state().repository !== null || host.readable().some(({ ctx }) => ctx.integrations.bucketStatus()),

    async run(evenIf) {
      host.refuseWhileLeaving("Nothing is backed up");
      const { toConfirm } = state();
      if (evenIf && toConfirm) {
        patch({ toConfirm: { ...toConfirm, evenIf } });
        // One under way may have been held already.
        await inFlight;
      }
      await backUp();
      return view();
    },

    deployKey(text) {
      const found = githubRepositoryOf(text);
      if (!found) throw new AppError("VALIDATION", "Paste the address of a repository on GitHub");
      return shownKey(keys.nextFor(`${found.owner}/${found.repo}`));
    },

    waitingKey() {
      const key = keys.next();
      return key && shownKey(key);
    },

    check,

    async connect({ publicKey, evenIf }) {
      host.refuseWhileLeaving("A repository can't be connected");
      const key = nextKey();
      const shown = () => {
        if (nextKey().publicKey === publicKey) return;
        throw new AppError("CONFLICT", "Another repository was chosen meanwhile: choose this one again");
      };
      shown();
      const found = await check();
      shown();
      if (found.status !== "ready") {
        throw new AppError("CONFLICT", `${key.repository} can't be backed up to yet: ${found.message}`);
      }
      if (found.content === "other") {
        throw new AppError("CONFLICT", `${key.repository} holds something else: choose an empty repository`);
      }
      // The page checked before it asked, but what counts is how the repository is now.
      if (!agreedTo(evenIf, found.public)) {
        throw new AppError(
          "CONFLICT",
          found.public
            ? `${key.repository} is public, so anybody could read your boards in it. Nothing was sent`
            : `GitHub didn't say whether ${key.repository} is private. Nothing was sent`,
        );
      }
      await inFlight;
      const before = state().repository;
      const again = before === key.repository;
      const sameBackup = again && found.content === "backup";
      // The clone is of the repository before, or of one deleted and made again under the same name. The first backup
      // writes every board into a new clone.
      if (!sameBackup) dropClone(before, { gone: again });
      keys.promote(key);
      if (!again) lastRunAt = null;
      patch({ repository: key.repository, toConfirm: null, ...(again ? (sameBackup ? {} : noFolders) : forgetRuns) });
      await backUp();
      return view();
    },

    async disconnect() {
      const { repository } = state();
      patch({ repository: null, ...forgetRuns });
      keys.forget();
      await inFlight;
      // Again: a run that was under way kept what it had done.
      patch(forgetRuns);
      dropClone(repository);
      lastRunAt = null;
      tell();
    },

    opened(id) {
      const board = host.readable().find((b) => b.id === id);
      if (board) tellBoard(board);
    },

    start() {
      if (timers.length > 0) return;
      timers.push(setTimeout(tick, STARTUP_DELAY_MS).unref(), setInterval(tick, TICK_MS).unref());
    },
    stop() {
      for (const timer of timers.splice(0)) clearTimeout(timer);
    },
  };
}

/** Why a backup is held, for the log, the notification and whoever wants to restore meanwhile. */
const heldLine = (repository: string, asks: OpenRepository): string =>
  `${asks === "public" ? `The repository ${repository} is public` : `GitHub didn't say whether ${repository} is private`}, ` +
  "so nothing is sent there until you say so in Settings → Backups.";

/** Whether a board's dump has nothing but what a new board starts with. */
function isAsNew({ manifest: _manifest, counters: _counters, settings, projects, ...rest }: BoardDump): boolean {
  return (
    Object.values(rest).every((rows) => rows.length === 0) &&
    // Its General project, as it was made.
    projects.every((project) => project.updated_at === project.created_at) &&
    settings.every(
      ({ key, value_json }) =>
        // The server keeps this itself, and starts with an empty list of providers.
        key === GENERAL_PROJECT_KEY || value_json === "[]",
    )
  );
}

/**
 * How the copies in the bucket are doing, for every board at once: the newest change copied, the first problem, and how many
 * boards have no copy that is known of.
 */
function bucketOf(host: BoardHost): BucketStatus | null {
  const readable = host.readable().flatMap(({ id, ctx }) => {
    const status = ctx.integrations.bucketStatus();
    return status ? [{ id, status }] : [];
  });
  const each = readable.map(({ status }) => status);
  const [first] = each;
  if (!first) return null;
  // One that can't be opened isn't looked after by anybody: whether its copy is whole isn't known.
  const confirmed = new Set(readable.flatMap(({ id, status }) => (status.database.lastCopiedAt ? [id] : [])));
  const newest = (times: Array<string | null>) => times.reduce((a, b) => (a && b ? (a > b ? a : b) : (a ?? b)), null);
  const sum = (count: (status: BucketStatus) => number) => each.reduce((n, status) => n + count(status), 0);
  return {
    name: first.name,
    database: {
      lastCopiedAt: newest(each.map((b) => b.database.lastCopiedAt)),
      error: each.find((b) => b.database.error)?.database.error ?? null,
      waiting: host.all().filter(({ id, moved }) => !moved && !confirmed.has(id)).length,
    },
    images: {
      copied: sum((b) => b.images.copied),
      waiting: sum((b) => b.images.waiting),
      missing: sum((b) => b.images.missing),
      lastCopiedAt: newest(each.map((b) => b.images.lastCopiedAt)),
      error: each.find((b) => b.images.error)?.images.error ?? null,
    },
  };
}
