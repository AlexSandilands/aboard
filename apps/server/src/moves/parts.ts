import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MAX_ATTACHMENT_BYTES,
  MOVE_MAX_DUMP_BYTES,
  MOVE_PART_BYTES,
  MigrationExtras,
  type BoardDump,
  type MoveImage,
  type MoveManifest,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import { attachmentRelPath, parseDump } from "../services/backup/files.ts";
import { openDatabase } from "../db/database.ts";
import { restoreBoard } from "../services/backup/restore.ts";
import { SAIL_PAUSED_KEY } from "../services/sailKeys.ts";

// The pieces a board travels in (ADR 0037): its dump in parts of at most MOVE_PART_BYTES, and each image by itself with
// its SHA-256. The side that receives them keeps them in `<data dir>/moves/<move id>/` until the board is built.

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Where a move's parts wait on the server that receives them. */
export const partsDir = (homeDir: string, moveId: string): string => join(homeDir, "moves", moveId);

/** The dump as the bytes that travel, cut into parts; a migration's carries its extras beside it, under `migration`. */
export function dumpParts(dump: BoardDump & { migration?: MigrationExtras }): {
  parts: Buffer[];
  bytes: number;
  sha256: string;
} {
  const whole = Buffer.from(JSON.stringify(dump));
  if (whole.length > MOVE_MAX_DUMP_BYTES) {
    throw new AppError(
      "VALIDATION",
      `The board is ${Math.ceil(whole.length / 1024 / 1024)} MB without its images, more than a move takes`,
    );
  }
  const parts: Buffer[] = [];
  for (let at = 0; at < whole.length; at += MOVE_PART_BYTES) parts.push(whole.subarray(at, at + MOVE_PART_BYTES));
  return { parts, bytes: whole.length, sha256: sha256(whole) };
}

/** The images a board has files for, with their hashes, and how many rows have no file. */
export function boardImages(dump: BoardDump, attachmentsDir: string): { images: MoveImage[]; missing: number } {
  const images: MoveImage[] = [];
  let missing = 0;
  const seen = new Set<string>();
  for (const row of dump.tasks.flatMap((b) => b.task_attachments)) {
    const path = attachmentRelPath(row);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const file = join(attachmentsDir, path);
    if (!existsSync(file)) {
      missing += 1;
      continue;
    }
    const bytes = readFileSync(file);
    images.push({ path, sha256: sha256(bytes), bytes: bytes.length });
  }
  return { images, missing };
}

/** One part of the dump, as received. Sending it again replaces it. */
export function writeDumpPart(dir: string, index: number, manifest: MoveManifest, bytes: Uint8Array): void {
  if (!Number.isInteger(index) || index < 0 || index >= manifest.parts) {
    throw new AppError("VALIDATION", `There is no part ${index} of ${manifest.parts}`);
  }
  if (bytes.length === 0 || bytes.length > MOVE_PART_BYTES)
    throw new AppError("VALIDATION", "A part is the wrong size");
  mkdirSync(join(dir, "dump"), { recursive: true });
  writeFileSync(join(dir, "dump", String(index)), bytes);
}

/** One image, as received: only one the manifest lists, and only with its hash. */
export function writeImage(dir: string, path: string, manifest: MoveManifest, bytes: Uint8Array): void {
  const image = manifest.images.find((i) => i.path === path);
  if (!image) throw new AppError("NOT_FOUND", `The move has no image ${path}`);
  if (bytes.length > MAX_ATTACHMENT_BYTES * 2 || sha256(bytes) !== image.sha256) {
    throw new AppError("VALIDATION", `The image ${path} arrived damaged: send it again`);
  }
  const file = join(dir, "images", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

/** What hasn't arrived yet: the dump's parts and the images, by index and path. */
export function stillMissing(dir: string, manifest: MoveManifest): { parts: number[]; images: string[] } {
  const parts = Array.from({ length: manifest.parts }, (_, i) => i).filter(
    (i) => !existsSync(join(dir, "dump", String(i))),
  );
  const images = manifest.images
    .filter((image) => {
      const file = join(dir, "images", image.path);
      return !existsSync(file) || statSync(file).size !== image.bytes;
    })
    .map((image) => image.path);
  return { parts, images };
}

/** The dump the parts make, checked against the manifest. */
export function assembledDump(dir: string, manifest: MoveManifest): BoardDump {
  return parseDump(assembledValue(dir, manifest));
}

/** A migration's dump and what it carries beside it (#399), checked against the manifest. */
export function assembledMigration(dir: string, manifest: MoveManifest): { dump: BoardDump; extras: MigrationExtras } {
  const value = assembledValue(dir, manifest);
  const extras = MigrationExtras.safeParse((value as { migration?: unknown } | null)?.migration ?? null);
  if (!extras.success)
    throw new AppError("VALIDATION", "The migration that arrived carries no history beside the board");
  return { dump: parseDump(value), extras: extras.data };
}

function assembledValue(dir: string, manifest: MoveManifest): unknown {
  const missing = stillMissing(dir, manifest);
  if (missing.parts.length > 0)
    throw new AppError("CONFLICT", `${missing.parts.length} part(s) of the board are missing`);
  const whole = Buffer.concat(
    Array.from({ length: manifest.parts }, (_, i) => readFileSync(join(dir, "dump", String(i)))),
  );
  if (whole.length !== manifest.dumpBytes || sha256(whole) !== manifest.dumpSha256) {
    throw new AppError("VALIDATION", "The board arrived damaged: its parts don't make the board that was sent");
  }
  let value: unknown;
  try {
    value = JSON.parse(whole.toString("utf8"));
  } catch {
    throw new AppError("VALIDATION", "The board that arrived isn't a board's backup");
  }
  return value;
}

/** Removes a move's parts. */
export function removeParts(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** The ids of the moves that have parts waiting, by their folders. */
export function partsFolders(homeDir: string): string[] {
  const root = join(homeDir, "moves");
  return existsSync(root) ? readdirSync(root) : [];
}

/**
 * Builds a new board from a move's dump and images into `target`, whose files must not be there: through the dump's
 * schema version as any restore, with its row counts and references checked, then every image copied and checked
 * against its hash. Sail starts paused on it. Throws, leaving the files for the caller to remove, on any failure.
 */
export function buildBoard(
  dump: BoardDump,
  target: { dbPath: string; attachmentsDir: string },
  {
    imagesFrom,
    images,
    extras = null,
  }: { imagesFrom: string; images: readonly MoveImage[]; extras?: MigrationExtras | null },
): void {
  if (existsSync(target.dbPath))
    throw new AppError("CONFLICT", "A board is already there; a move never writes into one");
  mkdirSync(dirname(target.dbPath), { recursive: true });
  restoreBoard(target.dbPath, dump, { extras });
  const wanted = new Set(dump.tasks.flatMap((b) => b.task_attachments).flatMap((row) => attachmentRelPath(row) ?? []));
  for (const image of images) {
    if (!wanted.has(image.path)) continue;
    const bytes = readFileSync(join(imagesFrom, image.path));
    if (sha256(bytes) !== image.sha256) throw new AppError("VALIDATION", `The image ${image.path} arrived damaged`);
    const to = join(target.attachmentsDir, image.path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, bytes);
    if (sha256(readFileSync(to)) !== image.sha256) {
      throw new AppError("INTERNAL", `The image ${image.path} couldn't be written whole: is the disk full?`);
    }
  }
  const db = openDatabase(target.dbPath);
  try {
    db.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)").run(SAIL_PAUSED_KEY, "true");
  } finally {
    db.close();
  }
}
