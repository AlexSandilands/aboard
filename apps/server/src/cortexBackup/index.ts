import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  agreedTo,
  backupFailure,
  backupFolderName,
  githubRepositoryOf,
  machineNameFrom,
  type Backups,
  type BucketStatus,
  type ConnectBackupInput,
  type DeployKey,
  type DeployKeyCheck,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { BoardSummary } from "../boards/types.ts";
import { AppError } from "../errors.ts";
import { commitMessage, createBackupClone, type RunGit } from "../integrations/backup/backup.ts";
import { createBackupKeys, isPublic, keysUrlOf, remoteOf, urlOf } from "../integrations/backup/githubKeys.ts";
import { messageOf, type Logger } from "../integrations/util.ts";
import { createServerSecretsService } from "../services/access/secrets.ts";
import { MACHINE_INFO_FILE, writeDumpDir } from "../services/backup/files.ts";
import { writeRepoIndex } from "../services/backup/repo.ts";
import { createRestoring, type Restoring } from "./restore.ts";
import { CLONE_FOLDER, NO_BACKUP, patchBackupState, readBackupState, SAVED_BY_FILE } from "./state.ts";

// Cortex's one backup, of all its boards, to a GitHub repository of its owner's (docs/features/backup.md, ADR 0051): every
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

export interface CortexBackup extends Restoring {
  view(): Backups;
  /** Backs up now, joining a run in progress. A failure is recorded in the status, not thrown. */
  run(): Promise<Backups>;
  /** Makes the next key for a repository, or returns the one that waits to be used there. */
  deployKey(repository: string): DeployKey;
  /** Whether the next key can push to its repository. */
  check(): Promise<DeployKeyCheck>;
  /**
   * Backs up with the next key from now on, starting now. Refuses a key that can't push, and a repository that isn't
   * private as far as its owner was told.
   */
  connect(input: ConnectBackupInput): Promise<Backups>;
  /** Stops backing up, and forgets the keys and the clone. What is on GitHub stays. */
  disconnect(): Promise<void>;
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

  /** Writes a board into its folder: the one that is its own by the manifest, else a new one with its name. */
  const writeBoard = (board: BoardSummary, claimed: Set<string>, using: (folder: string) => void): void => {
    const ctx = host.moving.contextOf(board.id);
    if (!ctx) throw new Error(board.error ?? "It can't be opened");
    const free = clone.folders().filter((f) => !claimed.has(f.folder));
    const before = state().folders[board.id]?.toLowerCase();
    const own =
      free.find((f) => f.folder.toLowerCase() === before && (f.instanceId ?? ctx.instanceId) === ctx.instanceId) ??
      free.find((f) => f.instanceId === ctx.instanceId);
    const folder = own?.folder ?? backupFolderName(board, [...clone.names(), ...claimed]);
    claimed.add(folder);
    using(folder);
    const dump = ctx.services.backup.dump();
    dump.manifest = {
      ...dump.manifest,
      instanceId: ctx.instanceId,
      machineName: computer(),
      board: {
        name: board.name,
        color: store.boards.get(board.id)!.color,
        archived: board.state === "archived",
        tasks: dump.tasks.filter((bundle) => bundle.task.deleted_at == null).length,
      },
    };
    const path = join(clone.dir, folder);
    writeDumpDir(path, dump, host.moving.attachmentsDirOf(board.id));
    // What tasks moved between machines by, until that went.
    rmSync(join(path, MACHINE_INFO_FILE), { force: true });
  };

  /**
   * The empty board a new Cortex starts with, beside others' folders: it makes way for those brought back (`bringSaved`), so
   * it takes none.
   */
  const leftOut = (folders: Record<string, string>): string | null => {
    const starter = clone.folders().length > 0 ? host.moving.untouchedStarter() : null;
    return starter && !folders[starter] ? starter : null;
  };

  /**
   * Writes every board, each on its own: one that can't be read keeps its last backup, and the rest go on. Returns the
   * folders of those that failed, which may hold half of one.
   */
  const writeBoards = async (): Promise<string[]> => {
    const halfway: string[] = [];
    const { unread: before, folders: kept } = state();
    const folders = { ...kept };
    const unread: typeof before = {};
    const claimed = new Set<string>();
    const starter = leftOut(folders);
    const all = boards().filter(({ id }) => id !== starter);
    for (const { id } of all) {
      // The server answers between two boards: a dump is read and written in one go.
      await nextTurn();
      const board = boards().find((b) => b.id === id);
      if (!board) continue;
      let used: string | null = null;
      try {
        writeBoard(board, claimed, (folder) => (used = folder));
        folders[id] = used!;
      } catch (error) {
        const why = messageOf(error);
        log.warn(`[backup] couldn't back up ${board.name}: ${why}`);
        unread[id] = { since: before[id]?.since ?? now().toISOString(), error: why };
        if (used) {
          halfway.push(used);
          await clone.discard(used);
        }
      }
    }
    patch({ unread, folders });
    const failed = Object.values(unread);
    if (failed.length > 0 && failed.length === all.length) throw new Error(`No board can be read: ${failed[0]!.error}`);
    return halfway;
  };

  /** Tells every board's inbox once the backup has failed for a day, and takes that back when it works again. */
  const tell = (): void => {
    const { failing, lastSuccessAt } = state();
    if (failing && now().getTime() - Date.parse(failing.since) < TELL_AFTER_MS) return;
    const day = (at: string) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
    for (const { archived, ctx, name } of host.readable()) {
      if (archived) continue;
      const { notifications } = ctx.services;
      try {
        if (!failing) notifications.resolve({ keyPrefix: FAILING_NOTICE });
        else {
          notifications.notify({
            kind: "backup_notice",
            title: "Your boards aren't being backed up",
            body:
              `The backup to GitHub has failed since ${day(failing.since)}. ${backupFailure(failing.error)} ` +
              (lastSuccessAt ? `The last good one is from ${day(lastSuccessAt)}.` : "None has worked yet."),
            dedupeKey: `${FAILING_NOTICE}${failing.since}`,
          });
        }
      } catch (cause) {
        log.warn(`[backup] couldn't tell ${name} about the backup: ${messageOf(cause)}`);
      }
    }
  };

  const runOnce = async (repository: string): Promise<void> => {
    let error: string | null = null;
    try {
      await clone.prepare(remoteOf(repository));
      // Offline, the run still commits here; the next one pushes it.
      error = await clone.pull();
      await clone.moveFlat(() => backupFolderName({ id: "old-board", name: "Old board" }, clone.names()));
      const halfway = await writeBoards();
      writeRepoIndex(clone.dir);
      await clone.commitAll(commitMessage, halfway);
      if (error === null) await clone.push();
    } catch (cause) {
      error ??= messageOf(cause);
    }
    // Disconnected, or connected to another one, while it ran: how it went is about neither.
    if (state().repository !== repository) return;
    const at = now().toISOString();
    lastRunAt = at;
    if (error === null) patch({ lastSuccessAt: at, failing: null });
    else {
      log.warn(`[backup] ${error}`);
      patch({ failing: { since: state().failing?.since ?? at, error } });
    }
    tell();
    void askPublic(repository);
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
    void backUp();
  };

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
    const { repository, lastSuccessAt, failing, unread, folders } = state();
    const all = boards();
    const saved = all.filter(({ id }) => id in folders);
    const starter = repository ? leftOut(folders) : null;
    return {
      bucket: bucketOf(host),
      repository: repository
        ? {
            name: repository,
            url: urlOf(repository),
            keysUrl: keysUrlOf(repository),
            keyReadable: keys.inUse() !== null,
            public: publicNow?.repository === repository ? publicNow.value : null,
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

  const forgetRuns = { lastSuccessAt: null, failing: null, unread: {}, folders: {} };

  return {
    ...createRestoring(host, {
      clone,
      log,
      now,
      /** The repository, with a clone of it there to read: a server that just moved has none yet. */
      async ready() {
        const { repository } = state();
        if (!repository) throw new AppError("CONFLICT", "Connect a repository on GitHub first");
        if (!clone.exists()) await backUp();
        if (!clone.exists()) throw new AppError("CONFLICT", backupFailure(state().failing?.error ?? ""));
        return repository;
      },
    }),
    view,

    async run() {
      host.refuseWhileLeaving("Nothing is backed up");
      await backUp();
      return view();
    },

    deployKey(text) {
      const found = githubRepositoryOf(text);
      if (!found) throw new AppError("VALIDATION", "Paste the address of a repository on GitHub");
      const repository = `${found.owner}/${found.repo}`;
      return { repository, publicKey: keys.nextFor(repository).publicKey, keysUrl: keysUrlOf(repository) };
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
      const again = state().repository === key.repository;
      // The clone is of the repository before, or of one deleted and made again under the same name. The first backup
      // writes every board into a new clone.
      if (!again || found.content !== "backup") clone.remove();
      keys.promote(key);
      if (!again) lastRunAt = null;
      patch({ repository: key.repository, ...(again ? {} : forgetRuns) });
      await backUp();
      return view();
    },

    async disconnect() {
      patch({ repository: null, ...forgetRuns });
      keys.forget();
      await inFlight;
      // Again: a run that was under way kept what it had done.
      patch(forgetRuns);
      clone.remove();
      lastRunAt = null;
      tell();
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

/** How the copies in the bucket are doing, for every board at once: the newest change copied, and the first problem. */
function bucketOf(host: BoardHost): BucketStatus | null {
  const each = host.readable().flatMap(({ ctx }) => ctx.integrations.bucketStatus() ?? []);
  const [first] = each;
  if (!first) return null;
  const newest = (times: Array<string | null>) => times.reduce((a, b) => (a && b ? (a > b ? a : b) : (a ?? b)), null);
  const sum = (count: (status: BucketStatus) => number) => each.reduce((n, status) => n + count(status), 0);
  return {
    name: first.name,
    database: {
      lastCopiedAt: newest(each.map((b) => b.database.lastCopiedAt)),
      error: each.find((b) => b.database.error)?.database.error ?? null,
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
