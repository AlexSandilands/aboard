import { randomInt } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BOARDS_SETTINGS_PLACE,
  BOARD_FILE_FORMAT,
  BOARD_FILE_MAX_BYTES,
  BOARD_FILE_MAX_HEADER_BYTES,
  BOARD_FILE_VERSION,
  BRAND,
  MAX_ATTACHMENT_BYTES,
  MigrationExtras,
  boardFileBodyBytes,
  parseBoardFileHeader,
  type BoardDump,
  type BoardFileHeader,
  type BoardFileSource,
  type MoveImage,
  type OldMachine,
  type OldWorktree,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import { sha256 } from "../moves/parts.ts";
import { parseDump } from "../services/backup/files.ts";

// The board file (#410, docs/features/board-moves.md#board-files): one header line of JSON, then each board's dump and
// its images, every piece with its length and SHA-256 in the header (`BoardFileHeader` in contracts). Written as a
// stream from the boards' databases and images, and read as one, piece by piece, into a folder of the reader's.

/** A board as it goes into a file. */
export interface FileBoard {
  name: string;
  color: number;
  archived: boolean;
  dump: BoardDump;
  /** What it carries beside the dump: its history, at the dump's schema. */
  extras: MigrationExtras;
  images: readonly MoveImage[];
  /** Where its images are read from. */
  attachmentsDir: string;
  folders: ReadonlyArray<{ projectId: string; folder: string }>;
  held: readonly string[];
}

export interface FileMeta {
  from: BoardFileSource;
  computer: string | null;
  runners: readonly string[];
  machines: readonly OldMachine[];
  worktrees: readonly OldWorktree[];
  now: Date;
}

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (): string => Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");

/** The header of a file of `boards`, and each board's dump as the bytes that follow it. */
function prepared(boards: readonly FileBoard[], meta: FileMeta): { header: BoardFileHeader; dumps: Buffer[] } {
  if (boards.length === 0) throw new AppError("VALIDATION", "There is no board to put in the file");
  const dumps = boards.map((b) => Buffer.from(JSON.stringify({ ...b.dump, migration: b.extras })));
  const header: BoardFileHeader = {
    format: BOARD_FILE_FORMAT,
    version: BOARD_FILE_VERSION,
    id: newId(),
    app: BRAND.id,
    appVersion: BRAND.version,
    createdAt: meta.now.toISOString(),
    from: meta.from,
    computer: meta.computer ? meta.computer.slice(0, 100) : null,
    runners: [...meta.runners].slice(0, 8),
    machines: [...meta.machines],
    worktrees: [...meta.worktrees],
    boards: boards.map((b, i) => ({
      name: b.name.slice(0, 60),
      color: b.color,
      archived: b.archived,
      dump: { bytes: dumps[i]!.length, sha256: sha256(dumps[i]!) },
      images: [...b.images],
      folders: [...b.folders],
      held: b.held.map((line) => line.slice(0, 500)),
    })),
  };
  return { header, dumps };
}

/** The file's bytes, in order: the header line, then each board's dump and images. An image read anew is checked. */
async function* chunks(header: BoardFileHeader, dumps: readonly Buffer[], boards: readonly FileBoard[]) {
  yield Buffer.from(`${JSON.stringify(header)}\n`);
  for (const [index, board] of boards.entries()) {
    yield dumps[index]!;
    for (const image of header.boards[index]!.images) {
      const bytes = readFileSync(join(board.attachmentsDir, image.path));
      if (bytes.length !== image.bytes || sha256(bytes) !== image.sha256) {
        throw new AppError("CONFLICT", `The image ${image.path} changed while the file was written`);
      }
      yield bytes;
    }
  }
}

/** A board file as a stream, for a download, and the header it starts with. */
export function boardFileStream(
  boards: readonly FileBoard[],
  meta: FileMeta,
): { header: BoardFileHeader; bytes: number; stream: Readable } {
  const { header, dumps } = prepared(boards, meta);
  const line = Buffer.byteLength(`${JSON.stringify(header)}\n`);
  return { header, bytes: line + boardFileBodyBytes(header), stream: Readable.from(chunks(header, dumps, boards)) };
}

/** Writes a board file to `path`, whole or not at all: it is written beside it and renamed once complete. */
export async function writeBoardFile(
  path: string,
  boards: readonly FileBoard[],
  meta: FileMeta,
): Promise<BoardFileHeader> {
  const { header, stream } = boardFileStream(boards, meta);
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.partial`;
  try {
    await pipeline(stream, createWriteStream(partial));
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  return header;
}

/** A board as read from a file: its dump and history, and its images in a folder of the reader's. */
export interface ReadFileBoard {
  entry: BoardFileHeader["boards"][number];
  dump: BoardDump;
  extras: MigrationExtras;
  imagesDir: string;
}

const damaged = (why: string) => new AppError("VALIDATION", `The board file is damaged: ${why}`);

/**
 * Reads the board file at `path` into `intoDir`: its header, checked, then every piece in order, each checked against
 * its length and hash. Refuses a file that isn't one, that a newer version wrote, that is too big, cut short or longer
 * than its pieces.
 */
export async function readBoardFile(
  path: string,
  intoDir: string,
): Promise<{ header: BoardFileHeader; boards: ReadFileBoard[] }> {
  const size = statSync(path).size;
  if (size > BOARD_FILE_MAX_BYTES) {
    throw new AppError(
      "VALIDATION",
      `The file is more than ${BOARD_FILE_MAX_BYTES / 1024 ** 3} GB, more than an import takes`,
    );
  }
  const file = await open(path, "r");
  try {
    let at = 0;
    const read = async (length: number): Promise<Buffer> => {
      const buffer = Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await file.read(buffer, got, length - got, at + got);
        if (bytesRead === 0) throw damaged("it is cut short. Copy or download it again.");
        got += bytesRead;
      }
      at += length;
      return buffer;
    };

    // The header line: read in blocks until its newline.
    const blocks: Buffer[] = [];
    let lineEnd = -1;
    let scanned = 0;
    while (lineEnd < 0) {
      const block = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await file.read(block, 0, block.length, scanned);
      if (bytesRead === 0) break;
      const piece = block.subarray(0, bytesRead);
      const newline = piece.indexOf(10);
      if (newline >= 0) lineEnd = scanned + newline;
      blocks.push(piece);
      scanned += bytesRead;
      if (lineEnd < 0 && scanned > BOARD_FILE_MAX_HEADER_BYTES) break;
    }
    if (lineEnd < 0 || lineEnd > BOARD_FILE_MAX_HEADER_BYTES) {
      // No line at all: one cut short in its header, or a file of something else.
      const start = Buffer.concat(blocks).subarray(0, 64).toString("utf8");
      if (start.startsWith(`{"format":"${BOARD_FILE_FORMAT}"`))
        throw damaged("it is cut short. Copy or download it again.");
      throw new AppError(
        "VALIDATION",
        `This isn't a board file: export one from ${BRAND.name}'s ${BOARDS_SETTINGS_PLACE} › Export`,
      );
    }
    let header: BoardFileHeader;
    try {
      header = parseBoardFileHeader(Buffer.concat(blocks).subarray(0, lineEnd).toString("utf8"));
    } catch (error) {
      throw new AppError("VALIDATION", (error as Error).message);
    }
    at = lineEnd + 1;
    const expected = at + boardFileBodyBytes(header);
    if (size < expected) throw damaged("it is cut short. Copy or download it again.");
    if (size > expected) throw damaged("it has more in it than its header says");

    const boards: ReadFileBoard[] = [];
    for (const [index, entry] of header.boards.entries()) {
      const bytes = await read(entry.dump.bytes);
      if (sha256(bytes) !== entry.dump.sha256) throw damaged(`the board ${entry.name} doesn't match its hash`);
      let value: unknown;
      try {
        value = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw damaged(`the board ${entry.name} isn't a board's backup`);
      }
      const extras = MigrationExtras.safeParse((value as { migration?: unknown } | null)?.migration ?? null);
      if (!extras.success) throw damaged(`the board ${entry.name} carries no history beside it`);
      const dump = parseDump(value);
      const imagesDir = join(intoDir, String(index), "images");
      const seen = new Set<string>();
      for (const image of entry.images) {
        if (seen.has(image.path)) throw damaged(`the image ${image.path} is in it twice`);
        seen.add(image.path);
        if (image.bytes > MAX_ATTACHMENT_BYTES * 2) throw damaged(`the image ${image.path} is too big`);
        const piece = await read(image.bytes);
        if (sha256(piece) !== image.sha256) throw damaged(`the image ${image.path} doesn't match its hash`);
        const to = join(imagesDir, image.path);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, piece);
      }
      boards.push({ entry, dump, extras: extras.data, imagesDir });
    }
    return { header, boards };
  } finally {
    await file.close();
  }
}
