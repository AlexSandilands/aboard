import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { configWith, type Config } from "../config.ts";
import type { BoardRecord } from "../db/repos/boards.ts";

// Where each board's files are (ADR 0033): the first board's in the data dir itself, as they were before a server could
// hold several, and every other board's in a folder of its own.

/** The folder in the data dir with every board but the first. Cortex's image has Litestream watch it. */
export const BOARDS_FOLDER = "boards";
export const BOARD_DB_FILE = "data.sqlite";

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
    ...(config.bucket ? { bucket: { ...config.bucket, path: boardBucketPath(config.bucket.path, board) } } : {}),
  });
}

const trimmed = (path: string): string => path.replace(/^\/+|\/+$/g, "");

/** Where in the bucket the server's own database is copied to: beside the first board's, so neither is in the other. */
export const serverBucketPath = (path: string): string => `${trimmed(path)}-server`;
/** Where in the bucket every board but the first is, each in a folder named after its id. */
export const boardsBucketPath = (path: string): string => `${trimmed(path)}-boards`;
/** Where in the bucket a board's database is copied to. Litestream names it after the file it watches. */
export const boardBucketPath = (path: string, { id, first }: Place): string =>
  first ? path : `${boardsBucketPath(path)}/${id}/${BOARD_DB_FILE}`;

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
