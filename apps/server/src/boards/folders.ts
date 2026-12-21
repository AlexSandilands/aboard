import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { configWith, type Config } from "../config.ts";
import type { BoardRecord } from "../db/repos/boards.ts";
import { boardInBucket } from "../bucketConfig.ts";
import { BOARD_DB_FILE, BOARDS_FOLDER } from "./onDisk.ts";

// Where each board's files are (ADR 0033): the first board's in the data dir itself, as they were before a server could
// hold several, and every other board's in a folder of its own.

type Place = Pick<BoardRecord, "id" | "first">;

export const boardFolder = (config: Pick<Config, "homeDir" | "dbPath">, { id, first }: Place): string =>
  first ? dirname(config.dbPath) : join(config.homeDir, BOARDS_FOLDER, id);

/** The config a board runs with: the server's, with the board's own database and folders. */
export function boardConfig(config: Config, board: Place): Config {
  if (board.first) return config;
  const folder = boardFolder(config, board);
  return configWith(config, {
    homeDir: folder,
    dbPath: join(folder, BOARD_DB_FILE),
    worktreesDir: join(folder, "worktrees"),
    attachmentsDir: join(folder, "attachments"),
    ...(config.bucket ? { bucket: boardInBucket(config.bucket, board, BOARD_DB_FILE) } : {}),
  });
}

/** What the first board has in the data dir. The rest of that folder is the server's and the other boards'. */
const FIRST_BOARDS_FILES = [
  BOARD_DB_FILE,
  `${BOARD_DB_FILE}-wal`,
  `${BOARD_DB_FILE}-shm`,
  `.${BOARD_DB_FILE}-litestream`,
  "attachments",
  "worktrees",
  "repos",
  "backup",
  "instance-id",
];

/** The databases that restores replaced and kept beside a board's own (services/backup/restore.ts), by name. */
const restoreCopiesIn = (folder: string): string[] =>
  readdirSync(folder).filter((name) => name.startsWith(`${BOARD_DB_FILE}.before-restore-`));

/** Whether a restore, live or offline, ever replaced the board: it keeps what it replaced beside it. */
export const wasRestored = (config: Pick<Config, "homeDir" | "dbPath">, board: Place): boolean => {
  const folder = boardFolder(config, board);
  return existsSync(folder) && restoreCopiesIn(folder).length > 0;
};

/** All of it, with the databases that restores replaced and kept beside it. */
const firstBoardsOwn = (folder: string): string[] => [...FIRST_BOARDS_FILES, ...restoreCopiesIn(folder)];

/** The name in `filesLeft` of a board's whole folder. */
const WHOLE_FOLDER = ".";

/**
 * Removes a deleted board's files, or only what was `left` of them, and returns the names of what is still there: on Windows a
 * file still open stays. Never ask again for a name that was gone: in the data dir it can be another board's by then.
 */
export function removeBoardFiles(
  config: Pick<Config, "homeDir" | "dbPath">,
  board: Place,
  left?: readonly string[] | null,
): string[] {
  const folder = boardFolder(config, board);
  const names = left ?? (board.first ? firstBoardsOwn(folder) : [WHOLE_FOLDER]);
  for (const name of names) {
    try {
      rmSync(join(folder, name), { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Tried again at the next start.
    }
  }
  return names.filter((name) => existsSync(join(folder, name)));
}
