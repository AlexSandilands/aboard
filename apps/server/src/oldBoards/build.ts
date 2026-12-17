import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BoardDump, MigrationExtras, MoveImage } from "@repo/contracts";
import { AppError } from "../errors.ts";
import { attachmentRelPath } from "../services/backup/files.ts";
import { openDatabase } from "../db/database.ts";
import { restoreBoard } from "../services/backup/restore.ts";
import { SAIL_PAUSED_KEY } from "../services/sailKeys.ts";

// Building a board brought into Cortex (#410): its images, each with its SHA-256, and the board itself, built apart from
// the list until it is whole.

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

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

/**
 * Builds a new board from a dump and its images into `target`, whose files must not be there: through the dump's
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
    throw new AppError("CONFLICT", "A board is already there; a new one is never written into it");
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
