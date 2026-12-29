import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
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
import { readdir } from "node:fs/promises";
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
// board's images and instance id, each file with its SHA-256, cut into parts of at most SERVER_MOVE_PART_BYTES. The images
// go ahead while the boards still run (`listImages`); the old Cortex makes the copy itself once its boards are archived.
// The new one keeps the parts by their file's content, so an image that came ahead isn't sent again wherever it is by
// then, puts the files together and checks them in a folder apart from the data it runs on.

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

/** A file by its content alone, however it is called. */
export type Content = Pick<ServerMoveFile, "bytes" | "sha256" | "parts">;

const partsOf = (bytes: number): number => Math.ceil(bytes / SERVER_MOVE_PART_BYTES);

export const partLength = (file: Content, index: number): number =>
  Math.min(SERVER_MOVE_PART_BYTES, file.bytes - index * SERVER_MOVE_PART_BYTES);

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
  checkSize(files);
  return { files, boards: described, counts };
}

/** Throws when `files` are more than a move takes. */
export function checkSize(files: readonly { bytes: number }[]): void {
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (total > SERVER_MOVE_MAX_BYTES) {
    throw new AppError("VALIDATION", `The server is ${Math.ceil(total / 1024 ** 3)} GB, more than a move takes`);
  }
}

/** An image as it goes ahead: its content, and where it was read. */
export interface ImageAhead extends Content {
  source: string;
}

/**
 * Every image in the boards' folders as of now, while the boards run: one deleted meanwhile is left out, and each content
 * is listed once. Read a piece at a time, as the server answers requests beside it.
 */
export async function listImages(boards: readonly Pick<SnapshotBoard, "folder">[]): Promise<ImageAhead[]> {
  const images = new Map<string, ImageAhead>();
  for (const board of boards) {
    const dir = join(board.folder, "attachments");
    const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(ifGone);
    for (const entry of entries ?? []) {
      if (!entry.isFile()) continue;
      const source = join(entry.parentPath, entry.name);
      const hash = createHash("sha256");
      let bytes = 0;
      try {
        for await (const chunk of createReadStream(source, { highWaterMark: 1024 * 1024 })) {
          hash.update(chunk as Buffer);
          bytes += (chunk as Buffer).length;
        }
      } catch (error) {
        ifGone(error);
        continue;
      }
      if (bytes === 0) continue;
      const sha256 = hash.digest("hex");
      images.set(sha256, { source, sha256, bytes, parts: partsOf(bytes) });
    }
  }
  return [...images.values()];
}

const ifGone = (error: unknown): null => {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw error;
};

/** Where a file of the copy is read from on the old Cortex: the databases from the copy, the rest from where it is. */
export const sourceOf = (homeDir: string, outDir: string, file: ServerMoveFile): string =>
  join(file.kind === "database" ? outDir : homeDir, file.path);

/** One part of a file, as it travels. */
export function readPart(source: string, file: Content, index: number): Buffer<ArrayBuffer> {
  if (!Number.isInteger(index) || index < 0 || index >= file.parts) {
    throw new AppError("NOT_FOUND", `${source} has no part ${index}`);
  }
  const length = partLength(file, index);
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(source, "r");
  try {
    let at = 0;
    while (at < length) {
      const read = readSync(fd, buffer, at, length - at, index * SERVER_MOVE_PART_BYTES + at);
      if (read === 0) throw new AppError("INTERNAL", `${source} changed while it was copied`);
      at += read;
    }
  } finally {
    closeSync(fd);
  }
  return buffer;
}

// --- The new Cortex's side ---

/** The parts that arrived, in a folder for each content: a file the manifest names elsewhere now is still the same one. */
const incoming = (dir: string, file: Content) => join(dir, "incoming", file.sha256);
/** An image sent ahead, until all of it arrived and it is what it was said to be. */
const ahead = (dir: string, file: Content) => join(dir, "ahead", file.sha256);

/** The part of `files` a call names, or why there is none of that size. */
function fileOfPart<T extends Content>(files: readonly T[], fileIndex: number, index: number, bytes: Uint8Array): T {
  const file = files[fileIndex];
  if (!file) throw new AppError("NOT_FOUND", `The copy has no file ${fileIndex}`);
  if (!Number.isInteger(index) || index < 0 || index >= file.parts) {
    throw new AppError("NOT_FOUND", `File ${fileIndex} of the copy has no part ${index}`);
  }
  if (bytes.length !== partLength(file, index)) throw new AppError("VALIDATION", "A part is the wrong size");
  return file;
}

/** Moved into place whole, so a part sent twice, or cut short by a stop, never leaves half of one. */
function putPart(folder: string, index: number, bytes: Uint8Array): void {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, String(index));
  writeFileSync(`${path}.tmp`, bytes);
  renameSync(`${path}.tmp`, path);
}

/** One part, as received, in any order. Sending it again replaces it. */
export function writePart(
  dir: string,
  manifest: ServerMoveManifest,
  fileIndex: number,
  index: number,
  bytes: Uint8Array,
): void {
  putPart(incoming(dir, fileOfPart(manifest.files, fileIndex, index, bytes)), index, bytes);
}

/**
 * One part of an image sent ahead. Once all of them are here the image counts as arrived, unless it isn't the content it
 * was announced as (it changed there while it was read): then its parts go, and the final list asks for what is there.
 */
export function writeImagePart(
  dir: string,
  images: readonly Content[],
  fileIndex: number,
  index: number,
  bytes: Uint8Array,
): void {
  const file = fileOfPart(images, fileIndex, index, bytes);
  if (missingParts(incoming(dir, file), file).length === 0) return;
  const folder = ahead(dir, file);
  putPart(folder, index, bytes);
  if (missingParts(folder, file).length > 0) return;
  const hash = createHash("sha256");
  for (let i = 0; i < file.parts; i++) hash.update(readFileSync(join(folder, String(i))));
  rmSync(incoming(dir, file), { recursive: true, force: true });
  if (hash.digest("hex") !== file.sha256) return rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(dir, "incoming"), { recursive: true });
  renameSync(folder, incoming(dir, file));
}

const missingParts = (folder: string, file: Content): number[] =>
  Array.from({ length: file.parts }, (_, i) => i).filter((i) => {
    const stat = statSync(join(folder, String(i)), { throwIfNoEntry: false });
    return stat?.size !== partLength(file, i);
  });

/** Of `files`, each content once: a file that is there twice travels once. */
function missingOf(files: readonly Content[], missing: (file: Content) => number[]): ServerMoveMissing {
  const seen = new Set<string>();
  const found: ServerMoveMissing["files"] = [];
  files.forEach((file, fileIndex) => {
    if (seen.has(file.sha256)) return;
    seen.add(file.sha256);
    const parts = missing(file);
    if (parts.length > 0) found.push([fileIndex, parts]);
  });
  return { files: found };
}

/** What hasn't arrived yet, for each file by its index. */
export const stillMissing = (dir: string, manifest: Pick<ServerMoveManifest, "files">): ServerMoveMissing =>
  missingOf(manifest.files, (file) => missingParts(incoming(dir, file), file));

/** The same of the images sent ahead, of which the parts of one cut short count too. */
export const imagesMissing = (dir: string, images: readonly Content[]): ServerMoveMissing =>
  missingOf(images, (file) =>
    missingParts(incoming(dir, file), file).length === 0 ? [] : missingParts(ahead(dir, file), file),
  );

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
  for (const file of manifest.files) {
    const to = join(staged, file.path);
    mkdirSync(dirname(to), { recursive: true });
    const fd = openSync(to, "w");
    try {
      for (let i = 0; i < file.parts; i++) {
        const part = readFileSync(join(incoming(dir, file), String(i)));
        writeSync(fd, part);
      }
    } finally {
      closeSync(fd);
    }
    if (sha256File(to) !== file.sha256) {
      throw new AppError("VALIDATION", `${file.path} arrived damaged: its parts don't make the file that was sent`);
    }
  }
}

/** Drops what came of files `manifest` doesn't have, and what of the images sent ahead never became whole. */
export function keepOnly(dir: string, manifest: ServerMoveManifest): void {
  rmSync(join(dir, "ahead"), { recursive: true, force: true });
  const root = join(dir, "incoming");
  if (!existsSync(root)) return;
  const wanted = new Set(manifest.files.map((file) => file.sha256));
  for (const name of readdirSync(root)) {
    if (!wanted.has(name)) rmSync(join(root, name), { recursive: true, force: true });
  }
}

/** Removes the parts once the files they make are checked. */
export function removeIncoming(dir: string): void {
  for (const folder of ["incoming", "ahead"]) rmSync(join(dir, folder), { recursive: true, force: true });
}
