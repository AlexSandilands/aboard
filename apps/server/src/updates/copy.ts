import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { BOARD_DB_FILE, BOARDS_FOLDER, SERVER_DB_FILE, boardDatabase, boardsOnDisk } from "../boards/onDisk.ts";
import { messageOf } from "../integrations/util.ts";
import { flush, readJson, writeDurably } from "../durableFile.ts";

// The copy of the data an update of Cortex makes, and how it comes back (ADR 0057): every database of Cortex and of this
// computer's runner, which the new version changes as it opens them. It is made while neither runs. Each data folder's
// copy is inside it, on the same disk, so putting it back is a rename for each database, which can be cut short anywhere
// and done again.

/** The folder in a data folder with its copy. */
export const COPY_FOLDER = "update-copy";
/** What a copy holds. Written last, so a copy without it isn't whole. */
const LIST_FILE = "copy.json";

/** Beside it, once a server that isn't the update's took up the folder: what it wrote since is only there. */
const TAKEN_FILE = "taken-up.json";

/** How many pages SQLite copies at a time: 40 MB, as nothing else needs the thread or the database meanwhile. */
const PAGES_AT_ONCE = 10_000;

const CopiedDatabase = z.object({
  /** In the data folder, and in the copy. */
  path: z.string(),
  /** Its `-wal` was copied too: only for a database that couldn't be read, which is copied as the files it is. */
  wal: z.boolean(),
  /** Which file the copy is on its disk, and its `-wal`: putting it back keeps that, so it tells one put back from one lost. */
  file: z.string(),
  walFile: z.string().nullable(),
});
const CopyList = z.object({ databases: z.array(CopiedDatabase) });

export interface DataDatabase {
  /** The data folder it is in. */
  home: string;
  path: string;
}

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const fileAt = (path: string): string | null => {
  try {
    return statSync(path, { bigint: true }).ino.toString();
  } catch {
    return null;
  }
};

/** The data folders an update changes: Cortex's, and its own runner's, which a Cortex in the cloud hasn't got. */
export interface DataHomes {
  cortex: string;
  runner: string | null;
}

/** Every database of the Cortex and the runner in these data folders, archived boards' too. One without a file is left out. */
export function databasesOf(homes: DataHomes): DataDatabase[] {
  const cortex = [
    join(homes.cortex, SERVER_DB_FILE),
    ...(boardsOnDisk(homes.cortex) ?? []).map((board) => boardDatabase(homes.cortex, board)),
  ].map((path) => ({ home: homes.cortex, path: relative(homes.cortex, path) }));
  return [...cortex, ...(homes.runner === null ? [] : storesOf(homes.runner))].filter(({ home, path }) =>
    existsSync(join(home, path)),
  );
}

/** A runner's stores, one for each of its boards and its first. */
function storesOf(home: string): DataDatabase[] {
  const folders = join(home, BOARDS_FOLDER);
  const stores = existsSync(folders) ? readdirSync(folders) : [];
  return [BOARD_DB_FILE, ...stores.map((id) => join(BOARDS_FOLDER, id, BOARD_DB_FILE))].map((path) => ({ home, path }));
}

const bytesOf = ({ home, path }: DataDatabase): number => sizeOf(join(home, path)) + sizeOf(join(home, `${path}-wal`));

/** Room an update needs on one disk, and what is free there now. */
export interface DiskRoom {
  /** A folder on it. */
  folder: string;
  needed: number;
  free: number;
}

/**
 * The disks without the room for an update: for a copy of `databases`, the same again for the new version to rewrite
 * them, and `also` (the release). The last update's copy makes way for this one, so what it takes comes off what the data
 * needs, and never off `also`, which is there before it goes.
 */
export function shortOfRoom(
  databases: readonly DataDatabase[],
  also: ReadonlyArray<{ folder: string; bytes: number }> = [],
  freeAt: (folder: string) => number = (folder) => {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize;
  },
): DiskRoom[] {
  const disks = new Map<number, { folder: string; also: number; data: number }>();
  const add = (folder: string, bytes: { also?: number; data?: number }) => {
    const { dev } = statSync(folder);
    const disk = disks.get(dev) ?? { folder, also: 0, data: 0 };
    disks.set(dev, { folder: disk.folder, also: disk.also + (bytes.also ?? 0), data: disk.data + (bytes.data ?? 0) });
  };
  for (const { folder, bytes } of also) add(folder, { also: bytes });
  for (const home of new Set(databases.map((db) => db.home))) add(home, { data: -copyBytes(home) });
  for (const database of databases) add(dirname(join(database.home, database.path)), { data: 2 * bytesOf(database) });
  return [...disks.values()]
    .map((disk) => ({
      folder: disk.folder,
      needed: disk.also + Math.max(0, disk.data),
      free: freeAt(disk.folder),
    }))
    .filter((disk) => disk.needed > disk.free);
}

/** What the copy in a data folder takes. */
export function copyBytes(home: string): number {
  const folder = join(home, COPY_FOLDER);
  if (!existsSync(folder)) return 0;
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + sizeOf(join(entry.parentPath, entry.name)), 0);
}

function check(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const rows = db.prepare("PRAGMA quick_check").all() as Array<{ quick_check: string }>;
    if (rows.length !== 1 || rows[0]!.quick_check !== "ok") throw new Error(rows[0]?.quick_check ?? "no answer");
  } finally {
    db.close();
  }
}

/** One database, consistent, whether or not its last changes are still in its `-wal`; then opened and checked. */
async function copyWhole(from: string, to: string): Promise<void> {
  const db = new DatabaseSync(from);
  try {
    await backup(db, to, { rate: PAGES_AT_ONCE });
  } finally {
    db.close();
  }
  check(to);
}

/**
 * Copies every database of these data folders, in place of the last update's copies, and flushes them to disk. One in `unreadable` (a board
 * that didn't open before the update) is copied as the files it is when it can't be copied as a database. Throws when any
 * other can't be copied whole, with what stood in the way.
 */
export async function makeCopy(
  homes: readonly string[],
  databases: readonly DataDatabase[],
  unreadable: ReadonlySet<string> = new Set(),
): Promise<void> {
  // Also for a folder with nothing to copy: its empty list says so, where none would say that its copy is gone.
  const copied = new Map(homes.map((home) => [home, [] as Array<z.infer<typeof CopiedDatabase>>]));
  for (const home of homes) {
    const folder = join(home, COPY_FOLDER);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  for (const { home, path } of databases) {
    const from = join(home, path);
    const to = join(home, COPY_FOLDER, path);
    mkdirSync(dirname(to), { recursive: true });
    let wal = false;
    try {
      await copyWhole(from, to);
    } catch (error) {
      if (!unreadable.has(from)) throw new Error(`${from} can't be copied: ${messageOf(error)}`, { cause: error });
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${to}${suffix}`, { force: true });
      copyFileSync(from, to);
      wal = existsSync(`${from}-wal`);
      if (wal) copyFileSync(`${from}-wal`, `${to}-wal`);
    }
    chmodSync(to, statSync(from).mode);
    for (const file of [to, ...(wal ? [`${to}-wal`] : []), dirname(to)]) flush(file);
    copied.get(home)!.push({ path, wal, file: fileAt(to)!, walFile: wal ? fileAt(`${to}-wal`) : null });
  }
  for (const [home, list] of copied) {
    writeDurably(join(home, COPY_FOLDER, LIST_FILE), `${JSON.stringify({ databases: list }, null, 2)}\n`);
    flush(home);
  }
}

/** What the folder's copy holds; null when it isn't whole: each file of it has to be there still, or be back already. */
function copyIn(home: string): z.infer<typeof CopyList> | null {
  const list = CopyList.nullable().parse(readJson(join(home, COPY_FOLDER, LIST_FILE)));
  const whole = list?.databases.every(({ path, file, wal, walFile }) => {
    const has = (name: string, id: string | null) =>
      existsSync(join(home, COPY_FOLDER, name)) || (id !== null && fileAt(join(home, name)) === id);
    return has(path, file) && (!wal || has(`${path}-wal`, walFile));
  });
  return whole ? list : null;
}

/**
 * Puts the copies in these data folders back in the place of what the new version made of the databases. Nothing may
 * have them open. Done again after it was cut short, it goes on: a database that is back already is the very file the copy
 * was. The copy stays, empty but for its list, until `dropCopy`. Returns the folders without a whole copy: with any,
 * nothing is put back.
 */
export function restoreCopy(homes: readonly string[]): string[] {
  // All asked first: with one folder's copy gone, the other's alone would leave the two at different versions.
  const lists = homes.map((home) => ({ home, list: copyIn(home) }));
  const without = lists.filter(({ list }) => !list).map(({ home }) => home);
  if (without.length > 0) return without;
  for (const { home, list } of lists) {
    for (const { path, wal } of list?.databases ?? []) {
      const copy = join(home, COPY_FOLDER, path);
      const live = join(home, path);
      if (!existsSync(copy)) continue;
      mkdirSync(dirname(live), { recursive: true });
      // What the new version wrote to them belongs to its database, and would be played into the old one.
      rmSync(`${live}-shm`, { force: true });
      // And what Litestream kept of it, in the image with a bucket: without that, it sends the bucket a whole new copy.
      rmSync(join(dirname(live), `.${basename(live)}-litestream`), { recursive: true, force: true });
      if (!wal) rmSync(`${live}-wal`, { force: true });
      else if (existsSync(`${copy}-wal`)) renameSync(`${copy}-wal`, `${live}-wal`);
      flush(dirname(live));
      renameSync(copy, live);
      flush(dirname(live));
    }
  }
  return [];
}

/**
 * Says of a data folder with a copy that a server is taking it up, before that opens anything in it: an update that goes
 * back leaves the folder to it (`takenUp`), also once that server has ended. Nothing where there is no copy.
 */
export function noteTakenUp(home: string): void {
  const folder = join(home, COPY_FOLDER);
  if (!existsSync(join(folder, LIST_FILE)) || takenUp(home)) return;
  writeDurably(join(folder, TAKEN_FILE), `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid })}\n`);
}

export const takenUp = (home: string): boolean => existsSync(join(home, COPY_FOLDER, TAKEN_FILE));

export function dropCopy(homes: readonly string[]): void {
  for (const home of homes) rmSync(join(home, COPY_FOLDER), { recursive: true, force: true });
}
