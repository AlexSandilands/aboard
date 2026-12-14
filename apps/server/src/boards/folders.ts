import { existsSync, rmSync } from "node:fs";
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
const FIRST_BOARDS_OWN = [
  BOARD_DB_FILE,
  `${BOARD_DB_FILE}-wal`,
  `${BOARD_DB_FILE}-shm`,
  `.${BOARD_DB_FILE}-litestream`,
  "attachments",
  "worktrees",
  "repos",
  "backup",
  "machine-tokens.json",
  "instance-id",
];

/** Removes a deleted board's files. Returns whether all of them are gone: on Windows one still open stays. */
export function removeBoardFiles(config: Pick<Config, "homeDir" | "dbPath">, board: Place): boolean {
  const folder = boardFolder(config, board);
  const paths = board.first ? FIRST_BOARDS_OWN.map((name) => join(folder, name)) : [folder];
  for (const path of paths) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Tried again at the next start.
    }
  }
  return paths.every((path) => !existsSync(path));
}
