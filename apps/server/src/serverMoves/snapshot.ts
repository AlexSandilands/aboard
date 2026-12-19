import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SERVER_MOVE_MAX_BYTES,
  SERVER_MOVE_PART_BYTES,
  type ServerMoveBoard,
  type ServerMoveFile,
  type ServerMoveManifest,
  type ServerMoveMissing,
} from "@repo/contracts";
import { BOARD_DB_FILE, BOARDS_FOLDER, SERVER_DB_FILE } from "../boards/onDisk.ts";
import { AppError } from "../errors.ts";

// The copy a whole server travels as (ADR 0043, docs/features/server-moves.md): every database as a consistent copy, every
// board's images and instance id, each file with its SHA-256, cut into parts of at most SERVER_MOVE_PART_BYTES. The old
// Cortex makes it once its boards are archived; the new one takes the parts in, puts the files together and checks them
// in a folder apart from the data it runs on.

/** Where a server move keeps its files on either side: the copy going out, the parts coming in, the staged data dir. */
export const serverMoveDir = (homeDir: string, moveId: string): string => join(homeDir, "server-moves", moveId);

/** The folder of every server move, which a start tidies. */
export const serverMovesRoot = (homeDir: string): string => join(homeDir, "server-moves");

/** What of a data dir is the server's data, and so what a move replaces: everything else stays (logs, the price list). */
export const SERVER_DATA_ITEMS = [
  SERVER_DB_FILE,
  `${SERVER_DB_FILE}-wal`,
  `${SERVER_DB_FILE}-shm`,
  BOARD_DB_FILE,
  `${BOARD_DB_FILE}-wal`,
  `${BOARD_DB_FILE}-shm`,
  "instance-id",
  "attachments",
  BOARDS_FOLDER,
] as const;

/** A board as the old Cortex copies it. */
export interface SnapshotBoard {
  id: string;
  name: string;
  /** It runs now (it is archived for the move), and runs again on the new host. */
  active: boolean;
  /** Its folder in the data dir: the data dir itself for the first board. */
  folder: string;
}

const toPosix = (path: string): string => path.split(sep).join("/");

export const sha256File = (path: string): string => {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
};

const partsOf = (bytes: number): number => Math.ceil(bytes / SERVER_MOVE_PART_BYTES);

function describe(path: string, kind: ServerMoveFile["kind"], file: string): ServerMoveFile {
  const bytes = statSync(file).size;
  return { path, kind, bytes, sha256: sha256File(file), parts: partsOf(bytes) };
}

/** Every file under `dir`, as paths relative to `root`. */
function filesUnder(root: string, dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => toPosix(relative(root, join(entry.parentPath, entry.name))));
}

/** A database copied whole and consistent, as of now, by a connection of its own: the server's stay open beside it. */
function copyDatabase(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { force: true });
  const db = new DatabaseSync(from, { readOnly: true });
  try {
    db.prepare("VACUUM INTO ?").run(to);
  } finally {
    db.close();
  }
}

/** Takes what opens a move (`key`, the browser's `secret` and `state`) out of every move a copy of the server's list keeps. */
function withoutMoveSecrets(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("UPDATE server_moves SET data_json = json_remove(data_json, '$.key', '$.secret', '$.state')");
  } finally {
    db.close();
  }
}

const count = (db: DatabaseSync, sql: string): number => (db.prepare(sql).get() as { n: number }).n;

/**
 * Makes the copy of the server in `homeDir` into `outDir`: its databases copied there, its images and instance ids
 * named where they are, as they don't change while the boards are archived. Returns the manifest's files and boards.
 */
export function makeSnapshot(
  homeDir: string,
  boards: readonly SnapshotBoard[],
  outDir: string,
): { files: ServerMoveFile[]; boards: ServerMoveBoard[]; counts: ServerMoveManifest["counts"] } {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const files: ServerMoveFile[] = [];
  const database = (path: string) => {
    const copy = join(outDir, path);
    copyDatabase(join(homeDir, path), copy);
    files.push(describe(path, "database", copy));
    return copy;
  };
  // The server's list first, its moves' keys and secrets taken out before it is described: the copy is written to disk
  // and sent, and the move's key opens the new host's side of the move.
  const serverCopy = join(outDir, SERVER_DB_FILE);
  copyDatabase(join(homeDir, SERVER_DB_FILE), serverCopy);
  withoutMoveSecrets(serverCopy);
  files.push(describe(SERVER_DB_FILE, "database", serverCopy));
  const server = new DatabaseSync(serverCopy, { readOnly: true });
  let counts: ServerMoveManifest["counts"];
  try {
    counts = {
      devices: count(server, "SELECT count(*) AS n FROM devices"),
      machines: count(server, "SELECT count(*) AS n FROM machines"),
    };
  } finally {
    server.close();
  }
  const described: ServerMoveBoard[] = [];
  for (const board of boards) {
    const folder = toPosix(relative(homeDir, board.folder));
    const at = (name: string) => (folder === "" ? name : `${folder}/${name}`);
    const dbPath = at(BOARD_DB_FILE);
    if (!existsSync(join(homeDir, dbPath))) {
      throw new AppError("CONFLICT", `The board "${board.name}" has no database to copy`);
    }
    const copy = database(dbPath);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      described.push({
        id: board.id,
        name: board.name,
        active: board.active,
        database: dbPath,
        tasks: count(db, "SELECT count(*) AS n FROM tasks"),
        projects: count(db, "SELECT count(*) AS n FROM projects"),
      });
    } finally {
      db.close();
    }
    const instance = at("instance-id");
    if (existsSync(join(homeDir, instance))) files.push(describe(instance, "file", join(homeDir, instance)));
    for (const path of filesUnder(homeDir, join(board.folder, "attachments"))) {
      files.push(describe(path, "file", join(homeDir, path)));
    }
  }
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (total > SERVER_MOVE_MAX_BYTES) {
    throw new AppError("VALIDATION", `The server is ${Math.ceil(total / 1024 ** 3)} GB, more than a move takes`);
  }
  return { files, boards: described, counts };
}

/** Where a file of the copy is read from on the old Cortex: the databases from the copy, the rest from where it is. */
export const sourceOf = (homeDir: string, outDir: string, file: ServerMoveFile): string =>
  join(file.kind === "database" ? outDir : homeDir, file.path);

/** One part of a file, as it travels. */
export function readPart(source: string, file: ServerMoveFile, index: number): Buffer {
  if (!Number.isInteger(index) || index < 0 || index >= file.parts) {
    throw new AppError("NOT_FOUND", `${file.path} has no part ${index}`);
  }
  const length = Math.min(SERVER_MOVE_PART_BYTES, file.bytes - index * SERVER_MOVE_PART_BYTES);
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(source, "r");
  try {
    let at = 0;
    while (at < length) {
      const read = readSync(fd, buffer, at, length - at, index * SERVER_MOVE_PART_BYTES + at);
      if (read === 0) throw new AppError("INTERNAL", `${file.path} changed while it was copied`);
      at += read;
    }
  } finally {
    closeSync(fd);
  }
  return buffer;
}

// --- The new Cortex's side ---

const incoming = (dir: string, fileIndex: number) => join(dir, "incoming", String(fileIndex));

const partLength = (file: ServerMoveFile, index: number) =>
  Math.min(SERVER_MOVE_PART_BYTES, file.bytes - index * SERVER_MOVE_PART_BYTES);

/** One part, as received. Sending it again replaces it. */
export function writePart(
  dir: string,
  manifest: ServerMoveManifest,
  fileIndex: number,
  index: number,
  bytes: Uint8Array,
): void {
  const file = manifest.files[fileIndex];
  if (!file) throw new AppError("NOT_FOUND", `The copy has no file ${fileIndex}`);
  if (!Number.isInteger(index) || index < 0 || index >= file.parts) {
    throw new AppError("NOT_FOUND", `${file.path} has no part ${index}`);
  }
  if (bytes.length !== partLength(file, index)) throw new AppError("VALIDATION", "A part is the wrong size");
  mkdirSync(incoming(dir, fileIndex), { recursive: true });
  const path = join(incoming(dir, fileIndex), String(index));
  writeFileSync(`${path}.tmp`, bytes);
  renameSync(`${path}.tmp`, path);
}

/** What hasn't arrived yet, for each file by its index. */
export function stillMissing(dir: string, manifest: ServerMoveManifest): ServerMoveMissing {
  const files: ServerMoveMissing["files"] = [];
  manifest.files.forEach((file, fileIndex) => {
    const parts = Array.from({ length: file.parts }, (_, i) => i).filter((i) => {
      const path = join(incoming(dir, fileIndex), String(i));
      return !existsSync(path) || statSync(path).size !== partLength(file, i);
    });
    if (parts.length > 0) files.push([fileIndex, parts]);
  });
  return { files };
}

/**
 * Puts every file together into `staged`, each checked against its hash. Throws, naming the first that doesn't match,
 * and leaves what it made for the caller to remove.
 */
export function assemble(dir: string, manifest: ServerMoveManifest, staged: string): void {
  const missing = stillMissing(dir, manifest);
  if (missing.files.length > 0) {
    throw new AppError("CONFLICT", `${missing.files.length} file(s) of the copy haven't all arrived`);
  }
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(staged, { recursive: true });
  manifest.files.forEach((file, fileIndex) => {
    const to = join(staged, file.path);
    mkdirSync(dirname(to), { recursive: true });
    const fd = openSync(to, "w");
    try {
      for (let i = 0; i < file.parts; i++) {
        const part = readFileSync(join(incoming(dir, fileIndex), String(i)));
        writeSync(fd, part);
      }
    } finally {
      closeSync(fd);
    }
    if (sha256File(to) !== file.sha256) {
      throw new AppError("VALIDATION", `${file.path} arrived damaged: its parts don't make the file that was sent`);
    }
  });
}

/** Removes the parts once the files they make are checked. */
export const removeIncoming = (dir: string): void => rmSync(join(dir, "incoming"), { recursive: true, force: true });
