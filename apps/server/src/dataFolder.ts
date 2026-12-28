import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SERVER_DB_FILE } from "./boards/onDisk.ts";
import type { Config } from "./config.ts";
import { unknownMigrations } from "./db/database.ts";
import { serverDatabaseIsNewer } from "./db/serverDatabase.ts";

// Whose a data folder is now. A server has its folder to itself for as long as it runs, and so has an update while it
// copies the data or puts it back (ADR 0057). The operating system keeps that, so it holds for a server too busy to answer
// and ends with its process, however that ended.

/**
 * An empty SQLite database, only ever locked: Node has no file lock of its own. Nothing else may open it, as the locks a
 * process has on a file end when it closes any handle of its own to it.
 */
const LOCK_FILE = "in-use.lock";
const SQLITE_BUSY = 5;

/** Another server, or an update, has the data folder: nobody's fault, and waited for. */
export class DataFolderInUseError extends Error {}

/** Takes the folder for this process, until what it returns is called. Throws `DataFolderInUseError` when it is taken. */
export function takeDataFolder(homeDir: string): () => void {
  mkdirSync(homeDir, { recursive: true });
  const lock = new DatabaseSync(join(homeDir, LOCK_FILE));
  try {
    lock.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new DataFolderInUseError(`another server is using ${homeDir}`, { cause: error });
  }
  return () => {
    if (lock.isOpen) lock.close();
  };
}

/** Whether another server, or an update, has the folder now. */
export function dataFolderInUse(homeDir: string): boolean {
  if (!existsSync(join(homeDir, LOCK_FILE))) return false;
  try {
    takeDataFolder(homeDir)();
    return false;
  } catch (error) {
    if (error instanceof DataFolderInUseError) return true;
    throw error;
  }
}

/** Whether a newer version used the data in `homeDir` last. A board other than the first says so at its own address. */
export const dataIsNewer = ({ dbPath, homeDir }: Pick<Config, "dbPath" | "homeDir">): boolean =>
  unknownMigrations(dbPath).length > 0 || serverDatabaseIsNewer(join(homeDir, SERVER_DB_FILE));
