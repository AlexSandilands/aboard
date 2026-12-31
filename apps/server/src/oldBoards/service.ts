import { randomInt } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { canonicalPath, isInside } from "../sail/worktrees.ts";
import type { Readable } from "node:stream";
import {
  BOARDS_SETTINGS_PLACE,
  BroughtBoards,
  type BroughtBoard,
  type DismissOldBoardsInput,
  MOVE_PART_BYTES,
  boardFileName,
  rejoinCommand,
  typedPathMatches,
  type BoardFileHeader,
  type BoardUpload,
  type BringingSail,
  type ListedBoard,
  type OldBoardsView,
  type OldFolderReport,
  type OldMachine,
  type RemoveOldFolderInput,
  type Requester,
  type StartBoardUpload,
} from "@repo/contracts";
import { z } from "zod";
import type { BoardHost } from "../boards/host.ts";
import { BRINGING_KEY } from "../boards/onDisk.ts";
import type { Config } from "../config.ts";
import { readBackupState } from "../cortexBackup/state.ts";
import { AppError } from "../errors.ts";
import { joinAddressOf } from "../http/addresses.ts";
import type { RunGit } from "../integrations/backup/backup.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { dumpMigrationExtras } from "../services/backup/dump.ts";
import {
  bringBoards,
  folderMachineOf,
  placeFolders,
  undoMade,
  type BoardToBring,
  type BringDeps,
  type WaitingFolder,
} from "./bring.ts";
import { boardFileStream, readBoardFile, readBoardFileHeader, type FileBoard } from "./file.ts";
import {
  hasOldData,
  oldDatabasesStamp,
  oldFolderRefusal,
  oldGitDirs,
  oldRemovalRefusal,
  hostedRunnerWarning,
  readOldFolder,
  workOnlyHere,
} from "./folder.ts";
import { runnerEvidence } from "../boards/legacyFolder.ts";
import { boardImages } from "./build.ts";
import { isConnected } from "../serverMoves/runners.ts";

// Cortex's side of bringing boards in and of board files (docs/features/board-moves.md#migrating-into-cortex): the
// old board server's folder on this computer, read and built here; a board file exported, or uploaded in parts and built
// here. One of these runs at a time.

/** Where the last bring from the old folder is kept, in `server.sqlite`'s settings. */
const BROUGHT_KEY = "oldBoardsBrought";
/** The board files imported here, by their id: one isn't imported again while its boards are here. */
const IMPORTED_KEY = "boardFilesImported";
/** Folders that wait for a runner of their computer (`WaitingFolder`). */
const WAITING_KEY = "broughtFolders";
/**
 * The starter board a first run's bring takes the place of, from its commit until it is gone: a stop between leaves it
 * here, and the next start finishes it (`replaceStarter`), so two boards don't keep one name. With the boards that came,
 * from the old folder or from a backup; an earlier version kept only its id, and only the former came.
 */
const STARTER_KEY = "oldBoardsStarter";
const Starter = z.union([
  z.object({ id: z.string(), by: z.array(z.string()) }),
  z.string().transform((id) => ({ id, by: null })),
]);
/**
 * What `BRINGING_KEY` keeps: the boards a bring or import under way has made so far, each written as its folder is,
 * before it is built or listed: written before the first, and gone once it ends either way. One a stop cut short leaves
 * it behind: the next start opens those boards held, and takes them off again (`undoBroken`); a bring before then does
 * that first.
 */
const Bringing = z.object({ at: z.string(), boards: z.array(z.object({ id: z.string(), name: z.string() })) });

/** The boards of a bring under way, or that a stop cut short: the host opens these held. */
export const boardsBringing = (store: BoardHost["store"]): string[] =>
  (Bringing.safeParse(store.settings.get(BRINGING_KEY)).data?.boards ?? []).map((b) => b.id);
/** How long an upload that isn't imported is kept. */
const UPLOAD_MS = 24 * 60 * 60_000;
/** The same for one a command line sent: longer than its import can wait for a yes. */
const COMMAND_UPLOAD_MS = 2 * 60 * 60_000;
/** How many a command line may have here at once: an agent needs no yes to send one. */
const COMMAND_UPLOADS = 3;

const Brought = BroughtBoards.extend({
  dataDir: z.string(),
  removed: z.boolean().default(false),
  /** The owner has done what it left by hand, and is done with the report. Counts only while the folder is gone. */
  dismissed: z.boolean().default(false),
  /** The boards there that couldn't be read, so weren't brought, each with why: the old folder is their only copy. */
  leftOut: z.array(z.string()).default([]),
});
type Brought = z.infer<typeof Brought>;
const Imported = z.record(z.string(), z.object({ at: z.string(), boardIds: z.array(z.string()) }));

const UploadMeta = z.object({
  bytes: z.number().int(),
  parts: z.number().int(),
  name: z.string(),
  at: z.string(),
  /** Which command line sends it (`BoardBringing.startUpload`). Null for a page's, which only the owner has. */
  by: z.string().nullable().default(null),
});

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (): string => Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");

export interface BoardBringing {
  /** The old folder on this computer, and what bringing it last did. */
  old(): Promise<OldBoardsView>;
  /** Reads the old folder and builds its boards here. */
  bringOld(by: Requester, options?: { replaceStarter?: boolean }): Promise<BroughtBoards>;
  /**
   * Deletes the old folder for good, once its boards are here: `typed` is its path, `warned` the view's warnings the
   * owner was shown.
   */
  removeOld(input: RemoveOldFolderInput): Promise<void>;
  /** The owner is done with what the last bring left to do by hand: it shows no more. Only once the old folder is gone, and with every board's folder lines in `shown`. */
  dismissOld(input: DismissOldBoardsInput): Promise<void>;
  /** The boards a file of these boards, or of every one, has. `leftOut`: those of every one that can't be read. */
  exportable(boardIds: readonly string[] | null): { boards: ListedBoard[]; leftOut: string[] };
  /** A file of these boards, or of every one. `leftOut`: the boards that couldn't be read, so aren't in it. */
  export(boardIds: readonly string[] | null): { fileName: string; bytes: number; stream: Readable; leftOut: string[] };
  /** What adding boards would do to Sail. */
  sail(): BringingSail;
  /** `by`: the command line that sends it, and the only one that may go on with it. Null for a page. */
  startUpload(input: StartBoardUpload, by?: string | null): BoardUpload;
  part(id: string, index: number, bytes: Uint8Array, by?: string | null): BoardUpload;
  /**
   * What a file that `by` sent says is in it, checked as far as it can be without reading all of it. No part of it is
   * taken after this, so what is imported later is what was looked at. One that is refused is deleted.
   */
  sealUpload(id: string, by: string): Promise<{ name: string; bytes: number; header: BoardFileHeader }>;
  /** Deletes one that won't be imported. */
  dropUpload(id: string): void;
  /** Reads an uploaded file and builds its boards here. */
  importUpload(id: string, by: Requester): Promise<BroughtBoards>;
  /**
   * Builds boards of the backup repository here (cortexBackup/restore.ts), all of them or none, and returns them in the
   * same order. With `replaceStarter` the starter board makes way for them, while it is untouched. `done` gets their ids in
   * the write that makes them stay.
   */
  bringSaved(
    boards: readonly BoardToBring[],
    how: { by: Requester; replaceStarter: boolean },
    done: (ids: string[]) => void,
  ): Promise<Array<{ id: string; name: string }>>;
  /** Sets folders that waited for their runner, and forgets old uploads. */
  sweep(): Promise<void>;
  /** At the start: takes off the list again the boards of a bring or import a stop cut short, so it is all or nothing. */
  undoBroken(): Promise<void>;
  /** A bring or import is under way, or one a stop cut short isn't undone yet: the server doesn't move then. */
  underWay(): boolean;
  /**
   * At the start: what to do about an old board server's folder whose boards aren't here yet, or null. This version
   * never opens that folder in place, so a first start leaves it as it was, and the owner brings its boards in.
   */
  notice(): string | null;
}

/**
 * The old folder, unless there is none, or it is this Cortex's own data dir or its runner's, or holds or is inside
 * either: those are in use, and Remove the old folder would delete them. A data dir set with `HOME` on an old install is
 * the service's runner's too.
 */
export function oldBoardDirOf(
  config: Pick<Config, "oldBoardHome" | "homeDir" | "localRunner">,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dir = config.oldBoardHome ? resolve(config.oldBoardHome) : null;
  if (!dir) return null;
  // As the file system names them, so a symlink, a short name or a root compares as what it is; Windows and macOS
  // also take any case of a name for the same folder.
  const named = (path: string) => {
    const real = canonicalPath(path);
    return platform === "win32" || platform === "darwin" ? real.toLowerCase() : real;
  };
  const old = named(dir);
  const inUse = [config.homeDir, config.localRunner?.homeDir].flatMap((home) => (home ? [named(home)] : []));
  return inUse.some((own) => isInside(own, old) || isInside(old, own)) ? null : dir;
}

/** A folder that waits no more: set, or refused with why (`notes`). */
type SettledFolder = Pick<WaitingFolder, "boardId" | "line"> & { notes: string[] };

/** The boards of a bring's result with the sentences of settled folders taken out, or replaced with why they were refused. */
function settleFolders(boards: readonly BroughtBoard[], settled: readonly SettledFolder[]): BroughtBoard[] {
  return boards.map((board) => {
    const folders = [...board.folders];
    for (const { line, notes } of settled.filter((s) => s.boardId === board.id)) {
      const at = line === undefined ? -1 : folders.indexOf(line);
      if (at < 0) folders.push(...notes);
      else folders.splice(at, 1, ...notes);
    }
    return { ...board, folders };
  });
}

/** The lines of `now` that weren't in `shown`, each counted as often as it is there: two projects can have the same one. */
function unseenLines(now: readonly string[], shown: readonly string[]): string[] {
  const left = [...shown];
  return now.filter((line) => {
    const at = left.indexOf(line);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/**
 * Whether a bring left something for the owner to do by hand: a held task to look at, a machine to join again, a backup
 * to connect again, or a folder the runner refused. A folder that still waits isn't: the sweep sets it.
 */
export function leftByHand(brought: BroughtBoards, waiting: readonly WaitingFolder[]): boolean {
  if (brought.machines.length > 0 || brought.backups.length > 0) return true;
  return brought.boards.some((board) => {
    const waits = new Set(waiting.filter((w) => w.boardId === board.id).map((w) => w.line));
    return board.held.length > 0 || board.folders.some((line) => !waits.has(line));
  });
}

/** What an upload takes beside itself as it is imported, in times its size: what is unpacked, and the boards made of that. */
const MADE_OF_UPLOAD = 2;

const freeSpaceAt = (folder: string): number => {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
};

export function createBoardBringing(
  host: BoardHost,
  deps: {
    log: Logger;
    now: () => Date;
    runGit: RunGit;
    ownRunner: () => string | null;
    /** Tests: stops a bring from the old folder after its `n`th board is listed (`BringDeps.crash`). */
    crash?: (n: number) => void;
    /** Tests: the bytes left on the disk that `folder` is on. */
    freeSpace?: (folder: string) => number;
  },
): BoardBringing {
  const { store, config } = host;
  const { log, now, freeSpace = freeSpaceAt } = deps;
  let working: Promise<unknown> = Promise.resolve();
  /** One bring or import at a time: two at once would race for the same names and records. */
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = working.then(work);
    working = turn.catch(() => {});
    return turn;
  };

  const oldDir = () => oldBoardDirOf(config);
  /** Where another machine reaches this Cortex, for the commands machines rejoin with. */
  const machineUrl = (): string | null => {
    const address = joinAddressOf(config);
    return address.listens ? address.url : null;
  };
  const machinesWith = (machines: readonly OldMachine[]): OldMachine[] =>
    machines.map((m) => ({ name: m.name, command: rejoinCommand(machineUrl()) }));

  const testCrash = deps.crash ? { crash: deps.crash } : {};
  const readBringing = () => Bringing.safeParse(store.settings.get(BRINGING_KEY)).data ?? null;
  const writeBringing = (boards: z.infer<typeof Bringing>["boards"]) =>
    store.write(() => store.settings.set(BRINGING_KEY, { at: now().toISOString(), boards }));
  /** A first run's bring a stop cut short after its commit: its starter board goes now, or gives up its name. */
  const finishReplacing = async (): Promise<void> => {
    const starter = Starter.safeParse(store.settings.get(STARTER_KEY)).data;
    if (!starter) return;
    const brought = readBrought();
    const by = starter.by ?? brought?.boards.map((b) => b.id) ?? [];
    const settled = await host.moving.replaceStarter(starter.id, { by }).then(
      () => true,
      (error: unknown) => {
        log.warn(`[boards] couldn't settle the starter board, and the next start tries again: ${messageOf(error)}`);
        return false;
      },
    );
    if (!settled) return;
    // Kept, as it was used since: the brought board that took its name has a free one, which the result names too.
    store.write(() => {
      if (brought) {
        const boards = brought.boards.map((b) => ({ ...b, name: store.boards.get(b.id)?.name ?? b.name }));
        store.settings.set(BROUGHT_KEY, { ...brought, boards });
      }
      store.settings.delete(STARTER_KEY);
    });
  };
  /** Takes off again what a bring cut short made, last first; what can't be stays in `BRINGING_KEY`, held. */
  const undoCut = async (): Promise<void> => {
    const broken = readBringing();
    if (!broken) return;
    const left: typeof broken.boards = [];
    for (const board of broken.boards.toReversed()) {
      try {
        await undoMade(host, board);
      } catch (error) {
        log.warn(`[boards] couldn't take ${board.name}, of a bring that was cut short, off again: ${messageOf(error)}`);
        left.unshift(board);
      }
    }
    if (left.length > 0) {
      writeBringing(left);
      log.warn(
        `[boards] a bring that was cut short left ${left.map((b) => `${b.name} (${b.id})`).join(", ")}, which couldn't be taken off again: the next start tries again`,
      );
    } else {
      store.write(() => store.settings.delete(BRINGING_KEY));
      logInfo(log, "boards", `undid a bring of ${broken.boards.length} board(s) that was cut short: bring them again`);
    }
  };
  /**
   * `bringBoards`, kept in `BRINGING_KEY` as it goes; its commit writes what it brought (`done`) with the key's end, at
   * once, and only then are its boards let go; the folders it set then replace those it kept waiting. Not over one that
   * was cut short: that is undone first, or this one is refused. Nor while the server moves away: the key alone would
   * stop the move.
   */
  const journaled = async (
    bring: (
      deps: Pick<BringDeps, "made" | "unmade" | "commit">,
    ) => Promise<{ boards: BroughtBoard[]; waiting: WaitingFolder[]; starterLeft?: string | null }>,
    done: (result: { boards: BroughtBoard[]; waiting: WaitingFolder[] }) => void,
    /** Once the folders are set: what was kept may say more now, which lines name the folders that wait. */
    placed?: (result: { boards: BroughtBoard[]; waiting: WaitingFolder[] }) => void,
  ): Promise<{ boards: BroughtBoard[]; waiting: WaitingFolder[] }> => {
    host.refuseWhileLeaving("Boards can't be brought in");
    await undoCut();
    const stuck = readBringing();
    if (stuck) {
      const names = stuck.boards.map((b) => `"${store.boards.get(b.id)?.name ?? b.name}"`).join(", ");
      throw new AppError(
        "CONFLICT",
        `A bring that was cut short left ${names}, which couldn't be taken off again. Restart the server, which tries again, then bring these`,
      );
    }
    let made: z.infer<typeof Bringing>["boards"] = [];
    // The starter board this one keeps for the next start: only it clears the key, never an import or another bring.
    let starter: string | null = null;
    writeBringing(made);
    const result = await bring({
      made: (board) => writeBringing((made = [...made.filter((b) => b.id !== board.id), board])),
      unmade: (board) => writeBringing((made = made.filter((b) => b.id !== board.id))),
      commit: async (kept) => {
        const tell = store.write(() => {
          done(kept);
          store.settings.delete(BRINGING_KEY);
          starter = kept.starter;
          if (starter) store.settings.set(STARTER_KEY, { id: starter, by: kept.boards.map((b) => b.id) });
          return host.moving.shareSettings(
            kept.boards.map((b) => b.id),
            { starter: kept.starter },
          );
        });
        tell();
        for (const board of kept.boards) await host.moving.release(board.id);
      },
    }).catch((error: unknown) => {
      // Taken off again, unless one couldn't be: that one waits, held, for the next start or bring.
      if (made.length === 0) store.write(() => store.settings.delete(BRINGING_KEY));
      throw error;
    });
    const ids = new Set(result.boards.map((b) => b.id));
    store.write(() => {
      store.settings.set(WAITING_KEY, [...readWaiting().filter((w) => !ids.has(w.boardId)), ...result.waiting]);
      // Settled either way, or left to the next start when that failed.
      if (starter && !result.starterLeft) store.settings.delete(STARTER_KEY);
      placed?.(result);
    });
    return result;
  };
  /** Of the repositories the old boards were backed up to: none once Cortex has a backup itself. */
  const backupsLeft = (backups: readonly string[]): string[] =>
    readBackupState(store)?.repository ? [] : [...backups];
  const readBrought = (): Brought | null => {
    const brought = Brought.safeParse(store.settings.get(BROUGHT_KEY)).data;
    return brought ? { ...brought, backups: backupsLeft(brought.backups) } : null;
  };
  const readWaiting = (): WaitingFolder[] => (store.settings.get(WAITING_KEY) as WaitingFolder[] | undefined) ?? [];

  /** Of `ids`, the boards still here. */
  const stillHere = (ids: readonly string[]) => ids.filter((id) => store.boards.get(id));
  /** The last bring from `dir`, while a board it brought is still here: until then the folder can be brought again. */
  const broughtFrom = (dir: string): Brought | null => {
    const brought = readBrought();
    if (!brought || brought.removed || brought.dataDir !== dir) return null;
    return stillHere(brought.boards.map((b) => b.id)).length > 0 ? brought : null;
  };
  /** What removing the old folder now would lose, each in a sentence (`OldBoardsView.warnings`). */
  const removeWarnings = async (dir: string, brought: Brought): Promise<string[]> => {
    const here = new Set(stillHere(brought.boards.map((b) => b.id)));
    const warnings = [
      ...brought.leftOut.map((line) => `${line}. It wasn't brought, so the old folder is its only copy.`),
      ...brought.boards
        .filter((b) => !here.has(b.id))
        .map((b) => `${b.name} was deleted here after it was brought: the old folder is its only copy.`),
    ];
    if (oldDatabasesStamp(dir).latest > Date.parse(brought.at)) {
      warnings.push(
        `The old board changed after its boards were brought on ${brought.at.slice(0, 10)}: what changed since isn't here.`,
      );
    }
    const hosted = hostedRunnerWarning(dir);
    if (hosted) warnings.push(hosted);
    // Looked at now, not as it was at the bring: work in them may have changed since.
    for (const tree of await workOnlyHere(oldGitDirs(dir), deps.runGit)) {
      if (tree.changes > 0) {
        warnings.push(
          `${tree.path} has ${tree.changes === 1 ? "a change" : `${tree.changes} changes`} nobody committed: removing the old folder deletes ${tree.changes === 1 ? "it" : "them"}.`,
        );
      }
      if (tree.unpushed > 0) {
        warnings.push(
          `${tree.path} has ${tree.unpushed === 1 ? "a commit" : `${tree.unpushed} commits`} on branches no remote has: removing the old folder deletes ${tree.unpushed === 1 ? "it" : "them"}.`,
        );
      }
    }
    return warnings;
  };
  /**
   * The last full read of the old folder, kept while its databases stay as they are: a read copies and migrates every
   * database and hashes every image, which is too much to do each time the page opens.
   */
  let lastRead: { dir: string; stamp: string; report: OldFolderReport } | null = null;

  const uploadsRoot = join(config.homeDir, "board-files");
  const uploadDir = (id: string) => {
    if (!/^[a-z0-9]{16}$/.test(id)) throw new AppError("NOT_FOUND", "No such upload");
    return join(uploadsRoot, id);
  };
  const metaOf = (id: string, by?: string | null) => {
    const dir = uploadDir(id);
    const meta = existsSync(join(dir, "meta.json"))
      ? UploadMeta.safeParse(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"))).data
      : undefined;
    if (!meta || (by !== undefined && meta.by !== by)) {
      throw new AppError("NOT_FOUND", "The upload is gone: start the import again");
    }
    return { dir, meta };
  };
  const missingOf = (dir: string, parts: number): number[] =>
    Array.from({ length: parts }, (_, i) => i).filter((i) => !existsSync(join(dir, "got", String(i))));

  /** Uploads an import has been asked for, waiting its turn or under way: the sweep leaves them to it. */
  const importing = new Set<string>();
  /** When an upload was last touched: started, or a part arrived. 0 when it can't be read, to go. */
  const touchedAt = (id: string): number => {
    try {
      const { dir, meta } = metaOf(id);
      return Math.max(Date.parse(meta.at), statSync(join(dir, "file")).mtimeMs);
    } catch {
      return 0;
    }
  };

  const keptFor = (id: string): number => {
    try {
      return metaOf(id).meta.by === null ? UPLOAD_MS : COMMAND_UPLOAD_MS;
    } catch {
      return 0;
    }
  };
  const refuseMissing = (dir: string, parts: number): void => {
    const missing = missingOf(dir, parts);
    if (missing.length > 0) throw new AppError("CONFLICT", `${missing.length} part(s) of the file haven't arrived`);
  };
  const refuseNoRoom = (bytes: number): void => {
    if (bytes > freeSpace(uploadsRoot)) {
      throw new AppError("CONFLICT", "Cortex has too little disk space left for this file and the boards in it");
    }
  };
  /** Keeps what comes without a yes from filling the disk that the boards are on. */
  const refuseUpload = (bytes: number, by: string): void => {
    host.refuseWhileLeaving("Boards can't be brought in");
    mkdirSync(uploadsRoot, { recursive: true });
    const here = readdirSync(uploadsRoot).flatMap((id) => {
      try {
        const { dir, meta } = metaOf(id);
        const missing = Math.min(missingOf(dir, meta.parts).length * MOVE_PART_BYTES, meta.bytes);
        // What has come is taken from the free space already. What is made of it isn't.
        return [{ by: meta.by, needs: missing + meta.bytes * MADE_OF_UPLOAD }];
      } catch {
        return [];
      }
    });
    if (here.filter((upload) => upload.by === by).length >= COMMAND_UPLOADS) {
      throw new AppError(
        "CONFLICT",
        "Too many files that were sent wait to be imported already. Have those answered on the board, or try again in two hours",
      );
    }
    // Whoever sent the others: they are all for the one disk, and may be sent and answered at once.
    refuseNoRoom(here.reduce((sum, { needs }) => sum + needs, bytes * (1 + MADE_OF_UPLOAD)));
  };
  const readImported = () => Imported.safeParse(store.settings.get(IMPORTED_KEY) ?? {}).data ?? {};
  const refuseImported = (fileId: string): void => {
    const before = readImported()[fileId];
    const here = before ? stillHere(before.boardIds) : [];
    if (before && here.length > 0) {
      throw new AppError(
        "CONFLICT",
        `This file was added here on ${before.at.slice(0, 10)}, and ${here.length} of its boards still are. Delete those to add it again.`,
      );
    }
  };
  const exportable = (boardIds: readonly string[] | null): { boards: ListedBoard[]; leftOut: string[] } => {
    const listed = host.list().filter((b) => boardIds === null || boardIds.includes(b.id));
    if (boardIds !== null && listed.length < boardIds.length) {
      throw new AppError("NOT_FOUND", boardIds.length === 1 ? "There is no such board" : "One of these boards is gone");
    }
    const boards = listed.filter((b) => host.moving.contextOf(b.id));
    const leftOut = listed.filter((b) => !boards.includes(b)).map((b) => b.name);
    if (boardIds !== null && leftOut.length > 0) {
      throw new AppError("CONFLICT", `${leftOut.join(" and ")} can't be read, so it can't be exported`);
    }
    if (boards.length === 0) throw new AppError("CONFLICT", "There is no board here that can be read");
    return { boards, leftOut };
  };

  /** A sweep is under way: one slow to hear from a runner isn't joined by the next. */
  let sweeping = false;
  /**
   * Sets each waiting folder whose runner is connected now, and keeps the rest waiting. The bring's result follows: a
   * folder that is set loses its sentence, and one the runner refuses has the reason in its place.
   */
  const placeWaiting = async (): Promise<void> => {
    const waiting = readWaiting();
    const left: WaitingFolder[] = [];
    const settled: SettledFolder[] = [];
    for (const entry of waiting) {
      const board = store.boards.get(entry.boardId);
      if (!board) {
        settled.push({ ...entry, notes: [] });
        continue;
      }
      // An archived board is read-only: its folders wait until it runs again.
      if (board.archivedAt !== null) {
        left.push(entry);
        continue;
      }
      const machineId = folderMachineOf(host, entry.runners);
      const machine = machineId ? store.machines.get(machineId) : null;
      // A checkout is set through the runner, so it waits until it is connected; and a board that can't be read has no
      // project to set it on.
      if (!machineId || !machine || !isConnected(host, machine) || !host.moving.contextOf(entry.boardId)) {
        left.push(entry);
        continue;
      }
      try {
        const placed = await placeFolders(host, entry.boardId, machineId, [entry], log);
        for (const w of placed.waiting) left.push({ ...entry, ...w });
        for (const note of placed.notes) log.warn(`[boards] a brought folder couldn't be set: ${note}`);
        if (placed.waiting.length === 0) settled.push({ ...entry, notes: placed.notes });
      } catch (error) {
        log.warn(`[boards] a brought folder couldn't be set: ${messageOf(error)}`);
        left.push(entry);
      }
    }
    // Written again only if it changed: a sweep that sets nothing changes nothing.
    if (left.length === waiting.length) return;
    store.write(() => {
      store.settings.set(WAITING_KEY, left);
      const brought = readBrought();
      if (brought) store.settings.set(BROUGHT_KEY, { ...brought, boards: settleFolders(brought.boards, settled) });
    });
  };

  return {
    async old() {
      const dir = oldDir();
      if (!dir || !hasOldData(dir)) {
        const brought = readBrought();
        // Removed since: what it brought shows only while something is left to do by hand, until it is dismissed.
        if (brought && !brought.dismissed && leftByHand(brought, readWaiting())) {
          return {
            found: true,
            report: {
              dataDir: brought.dataDir,
              refusal: null,
              boards: [],
              movedAlready: [],
              unreadable: brought.leftOut,
              machines: [],
              worktrees: [],
              backups: [],
            },
            brought,
            removed: true,
            warnings: [],
          };
        }
        return { found: false, dataDir: dir };
      }
      const brought = broughtFrom(dir);
      // Once brought, what is left to do is remove it: why that can't be done shows instead.
      const refusal = brought ? oldRemovalRefusal(dir) : oldFolderRefusal(dir);
      // Brought: what came shows, and the folder isn't read again.
      if (brought) {
        return {
          found: true,
          report: {
            dataDir: dir,
            refusal,
            boards: [],
            movedAlready: [],
            unreadable: brought.leftOut,
            machines: [],
            worktrees: [],
            backups: [],
          },
          brought,
          removed: false,
          warnings: await removeWarnings(dir, brought),
        };
      }
      const stamp = oldDatabasesStamp(dir).key;
      if (!refusal && lastRead?.dir === dir && lastRead.stamp === stamp) {
        return { found: true, report: lastRead.report, brought: null, removed: false, warnings: [] };
      }
      const read = await readOldFolder(dir, {
        runGit: deps.runGit,
        cortexUrl: machineUrl(),
        ownRunners: [deps.ownRunner()].filter((id): id is string => Boolean(id)),
      });
      lastRead = read.report.refusal ? null : { dir, stamp, report: read.report };
      return { found: true, report: read.report, brought: null, removed: false, warnings: [] };
    },

    bringOld: (by, { replaceStarter = false } = {}) =>
      inTurn(async () => {
        const dir = oldDir();
        if (!dir || !hasOldData(dir))
          throw new AppError("NOT_FOUND", "There is no old board server's data on this computer");
        const before = readBrought();
        const here = before ? stillHere(before.boards.map((b) => b.id)) : [];
        if (before && !before.removed && here.length > 0) {
          throw new AppError(
            "CONFLICT",
            `Its boards were brought here on ${before.at.slice(0, 10)}, and ${here.length} of them still are. Delete those to bring them again.`,
          );
        }
        const ownRunner = deps.ownRunner();
        const read = await readOldFolder(dir, {
          runGit: deps.runGit,
          cortexUrl: machineUrl(),
          ownRunners: ownRunner ? [ownRunner] : [],
        });
        if (read.report.refusal) throw new AppError("CONFLICT", read.report.refusal);
        if (read.boards.length === 0) throw new AppError("CONFLICT", "There are no boards there to bring");
        let result: Brought | null = null;
        await journaled(
          (journal) =>
            bringBoards(
              host,
              read.boards.map((b) => ({
                name: b.preview.name,
                color: b.preview.color,
                archived: b.preview.archived,
                dump: b.dump,
                extras: b.extras,
                images: b.images,
                imagesFrom: b.attachmentsDir,
                folders: b.folders,
                held: b.preview.held,
              })),
              // The folders are this computer's, and so on this Cortex's own runner.
              {
                by,
                now,
                log,
                runners: ownRunner ? [ownRunner] : [],
                from: "old-folder",
                replaceStarter,
                ...journal,
                ...testCrash,
              },
            ),
          (done) => {
            result = {
              boards: done.boards,
              machines: read.report.machines,
              worktrees: read.report.worktrees,
              backups: read.report.backups,
              at: now().toISOString(),
              dataDir: dir,
              removed: false,
              dismissed: false,
              leftOut: read.report.unreadable,
            };
            store.settings.set(BROUGHT_KEY, result);
            store.settings.set(WAITING_KEY, [...readWaiting(), ...done.waiting]);
          },
          // The boards' lines on their folders, set or waiting, are known only now.
          (placed) => store.settings.set(BROUGHT_KEY, { ...result!, boards: placed.boards }),
        );
        const built = result!;
        logInfo(log, "boards", `brought ${built.boards.length} board(s) from ${dir}`);
        return BroughtBoards.parse({ ...built, backups: backupsLeft(built.backups) });
      }),

    async removeOld({ typed, warned }) {
      const dir = oldDir();
      const brought = dir ? broughtFrom(dir) : null;
      if (!dir || !brought) {
        throw new AppError("CONFLICT", "Bring its boards here first: the old folder is removed only once they are");
      }
      if (!typedPathMatches(typed, dir)) throw new AppError("VALIDATION", `Type ${dir} to remove it`);
      const refusal = oldRemovalRefusal(dir);
      if (refusal) throw new AppError("CONFLICT", refusal);
      // Something it would lose that the owner wasn't shown: they look again first.
      const unseen = (await removeWarnings(dir, brought)).filter((w) => !warned.includes(w));
      if (unseen.length > 0) throw new AppError("CONFLICT", `Look at this before removing it: ${unseen.join(" ")}`);
      // Once more just before: a runner may have started on it while the warnings were looked for.
      const still = oldRemovalRefusal(dir);
      if (still) throw new AppError("CONFLICT", still);
      const late = hostedRunnerWarning(dir);
      if (late && !warned.includes(late)) throw new AppError("CONFLICT", `Look at this before removing it: ${late}`);
      rmSync(dir, { recursive: true, force: true });
      // Read again: a sweep may have settled a folder of it meanwhile.
      store.write(() => store.settings.set(BROUGHT_KEY, { ...(readBrought() ?? brought), removed: true }));
      logInfo(log, "boards", `removed the old board server's folder ${dir}`);
    },

    dismissOld: ({ shown }) =>
      inTurn(async () => {
        const dir = oldDir();
        if (dir && hasOldData(dir)) {
          throw new AppError("CONFLICT", "The old folder is still there: remove it first, then dismiss this");
        }
        const brought = readBrought();
        if (!brought) throw new AppError("CONFLICT", "No old boards were brought here, so there is nothing to dismiss");
        // The sweep may have written a refusal since the page read this: the owner sees it before it goes.
        const unseen = brought.boards.flatMap((board) =>
          unseenLines(board.folders, shown[board.id] ?? []).map((line) => `${board.name}: ${line}`),
        );
        if (unseen.length > 0) throw new AppError("CONFLICT", `Look at this before dismissing it: ${unseen.join(" ")}`);
        store.write(() => store.settings.set(BROUGHT_KEY, { ...brought, dismissed: true }));
      }),

    exportable,

    export(boardIds) {
      const { boards: readable, leftOut } = exportable(boardIds);
      const boards: FileBoard[] = [];
      for (const board of readable) {
        const ctx = host.moving.contextOf(board.id)!;
        const attachmentsDir = host.moving.attachmentsDirOf(board.id);
        boards.push({
          name: board.name,
          color: board.color,
          archived: board.state !== "open",
          // Read as the file is written, one board at a time.
          load: () => {
            const dump = ctx.services.backup.dump();
            // Its history; this server's own settings stay here.
            return { dump, extras: dumpMigrationExtras(ctx.db, []), images: boardImages(dump, attachmentsDir).images };
          },
          attachmentsDir,
          folders: [],
          held: [],
        });
      }
      const at = now();
      const file = boardFileStream(boards, {
        from: "cortex",
        computer: null,
        runners: [],
        machines: [],
        worktrees: [],
        now: at,
      });
      logInfo(log, "boards", `exported ${boards.length} board(s) to a file`);
      if (leftOut.length > 0) log.warn(`[boards] the export left out what couldn't be read: ${leftOut.join(", ")}`);
      return {
        fileName: boardFileName(
          boards.map((b) => b.name),
          at,
        ),
        bytes: file.bytes,
        stream: file.stream,
        leftOut,
      };
    },

    sail: () => host.moving.sailState(),

    startUpload(input, by = null) {
      if (by !== null) refuseUpload(input.bytes, by);
      const id = newId();
      const dir = uploadDir(id);
      mkdirSync(join(dir, "got"), { recursive: true });
      const parts = Math.ceil(input.bytes / MOVE_PART_BYTES);
      writeFileSync(
        join(dir, "meta.json"),
        JSON.stringify({ bytes: input.bytes, parts, name: input.name, at: now().toISOString(), by }),
      );
      // Its full size at once: each part is written where it goes.
      const fd = openSync(join(dir, "file"), "w");
      try {
        writeSync(fd, Buffer.alloc(1), 0, 1, input.bytes - 1);
      } finally {
        closeSync(fd);
      }
      return { id, parts, missing: Array.from({ length: parts }, (_, i) => i) };
    },

    part(id, index, bytes, by = null) {
      const { dir, meta } = metaOf(id, by);
      if (existsSync(join(dir, "sealed"))) throw new AppError("CONFLICT", "This file is complete, so it takes no more");
      if (!Number.isInteger(index) || index < 0 || index >= meta.parts) {
        throw new AppError("VALIDATION", `There is no part ${index} of ${meta.parts}`);
      }
      const wanted = index === meta.parts - 1 ? meta.bytes - index * MOVE_PART_BYTES : MOVE_PART_BYTES;
      if (bytes.length !== wanted) throw new AppError("VALIDATION", `Part ${index} is the wrong size: send it again`);
      const fd = openSync(join(dir, "file"), "r+");
      try {
        writeSync(fd, bytes, 0, bytes.length, index * MOVE_PART_BYTES);
      } finally {
        closeSync(fd);
      }
      writeFileSync(join(dir, "got", String(index)), "");
      return { id, parts: meta.parts, missing: missingOf(dir, meta.parts) };
    },

    async sealUpload(id, by) {
      const { dir, meta } = metaOf(id, by);
      host.refuseWhileLeaving("Boards can't be brought in");
      refuseMissing(dir, meta.parts);
      try {
        writeFileSync(join(dir, "sealed"), "", { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // The one that has it deletes it when it ends, so it is never another's too.
        throw new AppError(
          "CONFLICT",
          "This file is another request's already, which `requests list` shows. Send it again to import it once more",
        );
      }
      try {
        const header = await readBoardFileHeader(join(dir, "file"));
        refuseImported(header.id);
        return { name: meta.name, bytes: meta.bytes, header };
      } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    },

    dropUpload(id) {
      if (!importing.has(id)) rmSync(uploadDir(id), { recursive: true, force: true });
    },

    bringSaved: (boards, { by, replaceStarter }, done) =>
      inTurn(async () => {
        const { boards: built } = await journaled(
          (journal) =>
            bringBoards(host, boards, {
              by,
              now,
              log,
              runners: [],
              from: "cortex",
              replaceStarter,
              ...journal,
              ...testCrash,
            }),
          (kept) => done(kept.boards.map((b) => b.id)),
        );
        return built.map(({ id, name }) => ({ id, name }));
      }),

    importUpload: (id, by) => {
      importing.add(id);
      return inTurn(async () => {
        const { dir, meta } = metaOf(id);
        refuseMissing(dir, meta.parts);
        if (statSync(join(dir, "file")).size !== meta.bytes) throw new AppError("VALIDATION", "The upload is damaged");
        try {
          // Again, as the disk may have filled up while this waited for its yes.
          if (meta.by !== null) refuseNoRoom(meta.bytes * MADE_OF_UPLOAD);
          const read = await readBoardFile(join(dir, "file"), join(dir, "read"));
          refuseImported(read.header.id);
          const at = now().toISOString();
          const built = await journaled(
            (journal) =>
              bringBoards(
                host,
                read.boards.map((b) => ({
                  name: b.entry.name,
                  color: b.entry.color,
                  archived: b.entry.archived,
                  dump: b.dump,
                  extras: b.extras,
                  images: b.entry.images,
                  imagesFrom: b.imagesDir,
                  folders: b.entry.folders,
                  held: b.entry.heldNotes ?? b.entry.held,
                })),
                { by, now, log, runners: read.header.runners, from: read.header.from, ...journal },
              ),
            (done) => {
              store.settings.set(IMPORTED_KEY, {
                ...readImported(),
                [read.header.id]: { at, boardIds: done.boards.map((b) => b.id) },
              });
              store.settings.set(WAITING_KEY, [...readWaiting(), ...done.waiting]);
            },
          );
          logInfo(log, "boards", `imported ${built.boards.length} board(s) from a file`);
          return {
            boards: built.boards,
            machines: machinesWith(read.header.machines),
            worktrees: read.header.worktrees,
            backups: backupsLeft(read.header.backups),
            at,
          };
        } finally {
          // Imported or refused, the upload is done with: a damaged one is sent again from the start.
          rmSync(dir, { recursive: true, force: true });
        }
      }).finally(() => importing.delete(id));
    },

    undoBroken: () =>
      inTurn(async () => {
        await finishReplacing();
        await undoCut();
      }),

    underWay: () => readBringing() !== null,

    notice() {
      const dir = oldDir();
      // As the bring decides: a runner's folder, or one that can't be told, has no boards to bring.
      if (!dir || !hasOldData(dir) || broughtFrom(dir) || runnerEvidence(dir)) return null;
      return `The old board server's folder ${dir} has boards that aren't here, and nothing in it is changed: bring them in from ${BOARDS_SETTINGS_PLACE}.`;
    },

    async sweep() {
      if (existsSync(uploadsRoot)) {
        for (const id of readdirSync(uploadsRoot)) {
          if (importing.has(id)) continue;
          if (touchedAt(id) + keptFor(id) <= now().getTime()) {
            rmSync(join(uploadsRoot, id), { recursive: true, force: true });
          }
        }
      }
      if (sweeping || readWaiting().length === 0) return;
      sweeping = true;
      try {
        // In turn with brings and imports, which add to the list this writes back.
        await inTurn(placeWaiting);
      } finally {
        sweeping = false;
      }
    },
  };
}
