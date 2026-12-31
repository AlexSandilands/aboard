import { randomInt } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BOARDS_SETTINGS_PLACE,
  BOARD_FILE_FORMAT,
  BOARD_FILE_MAX_BOARDS,
  BOARD_FILE_MAX_BYTES,
  BOARD_FILE_MAX_HEADER_BYTES,
  BOARD_FILE_MAX_IMAGES,
  BOARD_FILE_VERSION,
  BRAND,
  BoardFileHeader,
  MAX_ATTACHMENT_BYTES,
  MOVE_MAX_DUMP_BYTES,
  MigrationExtras,
  boardFileBodyBytes,
  heldNoteLine,
  parseBoardFileHeader,
  type BoardDump,
  type BoardFileBoard,
  type BoardFileSource,
  type HeldNote,
  type MoveImage,
  type OldMachine,
  type OldWorktree,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import { sha256 } from "./build.ts";
import { parseDump } from "../services/backup/files.ts";
import { sailOnInDump } from "../services/sailOn.ts";

// The board file (docs/features/board-moves.md#board-files): one header line of JSON, then each board's dump and
// its images, every piece with its length and SHA-256 in the header (`BoardFileHeader` in contracts). Written as a
// stream from the boards' databases and images, and read as one, piece by piece, into a folder of the reader's.

/** What a board carries: its dump, its history beside it at the dump's schema, and the images the dump names. */
export interface FileBoardContent {
  dump: BoardDump;
  extras: MigrationExtras;
  images: readonly MoveImage[];
}

/**
 * A board as it goes into a file: its content as it is, or `load`, read when the file is written and let go once it is
 * on disk, so a file of many boards never holds every board's dump at once.
 */
export type FileBoard = {
  name: string;
  color: number;
  archived: boolean;
  /** Where its images are read from. */
  attachmentsDir: string;
  folders: ReadonlyArray<{ projectId: string; folder: string }>;
  held: readonly HeldNote[];
} & (FileBoardContent | { load: () => FileBoardContent });

export interface FileMeta {
  from: BoardFileSource;
  computer: string | null;
  runners: readonly string[];
  machines: readonly OldMachine[];
  worktrees: readonly OldWorktree[];
  backups?: readonly string[];
  now: Date;
}

/** What the header says of a board's dump, for whoever decides whether to import it before the dump is read. */
const insideOf = (dump: BoardDump): Required<Pick<BoardFileBoard, "counts" | "sail">> => ({
  counts: {
    tasks: dump.tasks.filter((b) => b.task.deleted_at == null).length,
    projects: dump.projects.length,
  },
  sail: sailOnInDump(dump),
});

/** The longest list the header keeps of machines, worktrees or a board's held tasks. */
const LIST_MAX = 1000;
const HELD_LINE_MAX = 500;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * The notes on held tasks, as many as the header takes, as sentences and as data: a cut one says it was cut, and past
 * the limit the last says how many more there were, so none is lost without a word.
 */
function heldInFile(all: readonly HeldNote[]): Required<Pick<BoardFileBoard, "held" | "heldNotes">> {
  const more = all.length - (LIST_MAX - 1);
  const notes: readonly HeldNote[] =
    all.length <= LIST_MAX
      ? all
      : [
          ...all.slice(0, LIST_MAX - 1),
          `${more} more notes on held tasks, which the file has no room for: read them on the old board before it is deleted.`,
        ];
  return {
    held: notes.map((note) => cut(heldNoteLine(note), HELD_LINE_MAX)),
    heldNotes: notes.map((note) =>
      typeof note === "string"
        ? cut(note, HELD_LINE_MAX)
        : { ...note, title: cut(note.title, HELD_LINE_MAX), machine: note.machine && cut(note.machine, 200) },
    ),
  };
}
const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (): string => Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");

const MB = 1024 * 1024;
const tooMuch = (why: string) => new AppError("VALIDATION", why);

/**
 * The header of a file of `boards`, its line, and each board's dump as the bytes that follow it. Refuses a file its
 * import would, before a byte is written: one found too big only after it was uploaded is gigabytes sent for nothing.
 */
function prepared(
  boards: readonly FileBoard[],
  meta: FileMeta,
  spool: string,
): { header: BoardFileHeader; line: Buffer; dumps: SpooledDump[] } {
  if (boards.length === 0) throw new AppError("VALIDATION", "There is no board to put in the file");
  if (boards.length > BOARD_FILE_MAX_BOARDS) {
    throw tooMuch(
      `That is ${boards.length} boards, and a file carries at most ${BOARD_FILE_MAX_BOARDS}: export them a few at a time`,
    );
  }
  // One board's dump at a time, written to `spool` and let go: the file is streamed from there.
  const dumps: SpooledDump[] = [];
  const inside: Array<Pick<BoardFileBoard, "counts" | "sail">> = [];
  const images: Array<readonly MoveImage[]> = [];
  for (const [index, board] of boards.entries()) {
    const content = "load" in board ? board.load() : board;
    const bytes = Buffer.from(JSON.stringify({ ...content.dump, migration: content.extras }));
    if (bytes.length > MOVE_MAX_DUMP_BYTES) {
      throw tooMuch(
        `${board.name}'s tasks and history are more than ${MOVE_MAX_DUMP_BYTES / MB} MB, more than an import takes`,
      );
    }
    if (content.images.length > BOARD_FILE_MAX_IMAGES) {
      throw tooMuch(
        `${board.name} has ${content.images.length} images, and a file carries at most ${BOARD_FILE_MAX_IMAGES} for a board`,
      );
    }
    const path = join(spool, String(index));
    writeFileSync(path, bytes, { mode: 0o600 });
    dumps.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
    images.push(content.images);
    inside.push(insideOf(content.dump));
  }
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
    // Lists to read, not to build from: past the limit, the first of them.
    machines: meta.machines.slice(0, LIST_MAX),
    worktrees: meta.worktrees.slice(0, LIST_MAX),
    backups: [...(meta.backups ?? [])],
    boards: boards.map((b, i) => ({
      name: b.name.slice(0, 60),
      color: b.color,
      archived: b.archived,
      ...inside[i]!,
      dump: { bytes: dumps[i]!.bytes, sha256: dumps[i]!.sha256 },
      images: [...images[i]!],
      folders: [...b.folders],
      ...heldInFile(b.held),
    })),
  };
  // Whatever else its import would refuse, named rather than found as "damaged" after the upload.
  const checked = BoardFileHeader.safeParse(header);
  if (!checked.success) {
    const issue = checked.error.issues[0]!;
    throw new AppError("VALIDATION", `The file can't be written: ${issue.path.join(".")} ${issue.message}`);
  }
  const line = Buffer.from(`${JSON.stringify(header)}\n`);
  if (line.length > BOARD_FILE_MAX_HEADER_BYTES) {
    throw tooMuch(
      `The list of what is in the file comes to more than ${BOARD_FILE_MAX_HEADER_BYTES / MB} MB, more than an import takes: export the boards a few at a time`,
    );
  }
  const total = line.length + boardFileBodyBytes(header);
  if (total > BOARD_FILE_MAX_BYTES) {
    throw tooMuch(
      `The boards come to more than ${BOARD_FILE_MAX_BYTES / 1024 ** 3} GB, more than an import takes: export them a few at a time`,
    );
  }
  return { header, line, dumps };
}

/** A board's dump as written while the header was made, to be streamed from there. */
interface SpooledDump {
  path: string;
  bytes: number;
  sha256: string;
}

/**
 * The file's bytes, in order: the header line, then each board's dump and images. An image read anew is checked. The
 * spooled dumps go once the stream ends, however it ends.
 */
async function* chunks(
  header: BoardFileHeader,
  line: Buffer,
  dumps: readonly SpooledDump[],
  boards: readonly FileBoard[],
  spool: string,
) {
  try {
    yield* fileChunks(header, line, dumps, boards);
  } finally {
    rmSync(spool, { recursive: true, force: true });
  }
}

async function* fileChunks(
  header: BoardFileHeader,
  line: Buffer,
  dumps: readonly SpooledDump[],
  boards: readonly FileBoard[],
) {
  yield line;
  for (const [index, board] of boards.entries()) {
    for await (const chunk of createReadStream(dumps[index]!.path)) yield chunk as Buffer;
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
  { tempDir = tmpdir() }: { tempDir?: string } = {},
): { header: BoardFileHeader; bytes: number; stream: Readable } {
  const spool = mkdtempSync(join(tempDir, `${BRAND.id}-board-file-`));
  try {
    const { header, line, dumps } = prepared(boards, meta, spool);
    const stream = Readable.from(chunks(header, line, dumps, boards, spool));
    // Also when it is let go before a byte is read: the generator's own cleanup runs only once it has started.
    stream.once("close", () => rmSync(spool, { recursive: true, force: true }));
    return { header, bytes: line.length + boardFileBodyBytes(header), stream };
  } catch (error) {
    rmSync(spool, { recursive: true, force: true });
    throw error;
  }
}

/** Writes a board file to `path`, whole or not at all: it is written beside it and renamed once complete. */
export async function writeBoardFile(
  path: string,
  boards: readonly FileBoard[],
  meta: FileMeta,
  options: { tempDir?: string } = {},
): Promise<BoardFileHeader> {
  // Its place first: the dumps are spooled only for a file that can be written.
  mkdirSync(dirname(path), { recursive: true });
  const { header, stream } = boardFileStream(boards, meta, options);
  const partial = `${path}.partial`;
  try {
    await pipeline(stream, createWriteStream(partial));
    renameSync(partial, path);
  } catch (error) {
    // Whatever failed, the spool goes with the stream (`boardFileStream`).
    stream.destroy();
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

/** The header of an open board file, checked against the file's size, and where the pieces it lists begin. */
async function headerOf(file: FileHandle, size: number): Promise<{ header: BoardFileHeader; bodyAt: number }> {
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
      `This isn't a board file: download one from a board's menu in ${BRAND.name}'s ${BOARDS_SETTINGS_PLACE}`,
    );
  }
  let header: BoardFileHeader;
  try {
    header = parseBoardFileHeader(Buffer.concat(blocks).subarray(0, lineEnd).toString("utf8"));
  } catch (error) {
    throw new AppError("VALIDATION", (error as Error).message);
  }
  const bodyAt = lineEnd + 1;
  const expected = bodyAt + boardFileBodyBytes(header);
  if (size < expected) throw damaged("it is cut short. Copy or download it again.");
  if (size > expected) throw damaged("it has more in it than its header says");
  return { header, bodyAt };
}

/** What the board file at `path` says is in it, without reading what it is about. */
export async function readBoardFileHeader(path: string): Promise<BoardFileHeader> {
  const file = await open(path, "r");
  try {
    return (await headerOf(file, statSync(path).size)).header;
  } finally {
    await file.close();
  }
}

/**
 * Reads the board file at `path` into `intoDir`: its header, checked, then every piece in order, each checked against
 * its length and hash. Refuses a file that isn't one, that a newer version wrote, that is too big, cut short or longer
 * than its pieces, or whose boards aren't what its header says of them.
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

    const { header, bodyAt } = await headerOf(file, size);
    at = bodyAt;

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
      // A yes to the import was given to what the header says. Older files say nothing of these.
      const { counts, sail } = insideOf(dump);
      if (
        (entry.counts && (entry.counts.tasks !== counts.tasks || entry.counts.projects !== counts.projects)) ||
        (entry.sail !== undefined && entry.sail !== sail)
      ) {
        throw damaged(`the board ${entry.name} isn't what its header says it is`);
      }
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
