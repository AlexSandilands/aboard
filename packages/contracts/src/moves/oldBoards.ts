import { z } from "zod";
import { BRAND } from "../brand.ts";
import { LabelHue } from "../labels.ts";
import { MigrationProject, MoveImage, MOVE_MAX_DUMP_BYTES, Sha256Hex } from "./moves.ts";
import { SERVER_LAUNCHER_NAME } from "../fleet/runnerInstall.ts";

// Bringing boards into a Cortex without the server they ran on (docs/features/board-moves.md#migrating-into-cortex):
// a Cortex on this computer reads the old board server's data folder itself, read-only; any Cortex takes a board file,
// written from that folder or exported from another Cortex. Both build the boards as the first migration into Cortex did: with all their
// history, projects of one repository combined, machines' numbers made the board's.

/** Cortex: the old board server's data folder on its computer. `GET`: what is there. `POST …/bring`: build it here. */
export const OLD_BOARDS_PATH = "/api/old-boards";
/**
 * Cortex: board files. `GET` says what adding one does to Sail; `GET …/export?board=<id>` (none: every board) downloads one; `POST` starts an upload
 * (`StartBoardUpload`), `PUT …/<id>/parts/<n>` sends each part of `MOVE_PART_BYTES`, `POST …/<id>/import` builds it.
 */
export const BOARD_FILES_PATH = "/api/board-files";
/**
 * Whether Sail is on for any board of the server. Adding boards pauses it where it is on, or where it is on for one of
 * those that come; where it is off or paused already, nothing changes.
 */
export type BringingSail = "on" | "off" | "paused";
/** `GET BOARD_FILES_PATH`. */
export interface BoardFilesView {
  sail: BringingSail;
}
/**
 * On the answer to `GET BOARD_FILES_PATH/export` of every board: the names of those that couldn't be read, so aren't in
 * the file, as JSON, URI-encoded. Absent when every board is in it.
 */
export const BOARD_FILE_LEFT_OUT_HEADER = "x-boards-left-out";

// --- The old data folder ---

/** A task a machine held: it comes as the board last knew it, and what the machine changed since stays there. */
export const HeldTask = z.object({
  /** Its number there, `#12`. */
  task: z.string(),
  title: z.string(),
  /** Null: one that was removed. */
  machine: z.string().nullable(),
  /** The prefix of the tasks that machine numbers (the `E` of `#E7`), which tells it from another of its name. */
  prefix: z.string().nullable(),
  /** The day the board last heard of it, `2026-12-25`. */
  since: z.string(),
});
export type HeldTask = z.infer<typeof HeldTask>;

/**
 * What to know of a task a machine held: the task, or a sentence. A sentence is what the owner asked of one meanwhile,
 * and every note of a result or file from before the tasks were sent as data.
 */
export const HeldNote = z.union([HeldTask, z.string()]);
export type HeldNote = z.infer<typeof HeldNote>;

/** A note as a sentence of its own, for a terminal and for a version that reads only sentences. */
export function heldNoteLine(note: HeldNote): string {
  if (typeof note === "string") return note;
  const machine = note.machine ?? "a machine that was removed";
  return `${note.task} ${note.title}: held by ${machine}. It comes as the board last knew it: changes made on ${machine} since ${note.since} aren't brought.`;
}

/** One board of the old folder, as it would come into Cortex. */
export const OldBoard = z.object({
  /** Its id there, which Cortex doesn't keep. */
  id: z.string(),
  name: z.string(),
  color: LabelHue,
  /** Archived there: it comes archived. */
  archived: z.boolean(),
  counts: z.object({
    tasks: z.number().int(),
    projects: z.number().int(),
    images: z.number().int(),
    /** Tasks a machine numbered (`#E7`), which get board numbers on Cortex. */
    machineNumbered: z.number().int(),
    sailRuns: z.number().int(),
    notifications: z.number().int(),
  }),
  /** Images it has a row for but no file: they can't come. */
  missingImages: z.number().int(),
  projects: z.array(MigrationProject),
  /** Tasks a machine held, and what the owner asked of them meanwhile. */
  held: z.array(HeldNote),
  /** Sail is on for it there, so bringing it in pauses Sail here. */
  sail: z.boolean(),
});
export type OldBoard = z.infer<typeof OldBoard>;

/** A machine of the old server. It isn't contacted: it joins Cortex again with a code, by `command`. */
export const OldMachine = z.object({
  name: z.string(),
  /** `<id>-server connect <Cortex's address> <code>`, the code from Cortex's Add machine. */
  command: z.string(),
});
export type OldMachine = z.infer<typeof OldMachine>;

/**
 * A worktree or clone in the old folder with work nothing else has: it stays where it is. `changes` not committed, and
 * `unpushed` commits on branches no remote has.
 */
export const OldWorktree = z.object({
  path: z.string(),
  changes: z.number().int(),
  unpushed: z.number().int().min(0).default(0),
});
export type OldWorktree = z.infer<typeof OldWorktree>;

/** What only a worktree or clone of the old folder has, as a phrase: `2 changes not committed, 1 commit not pushed`. */
export function oldWorktreeWork(tree: OldWorktree): string {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [
    tree.changes > 0 ? `${count(tree.changes, "change")} not committed` : null,
    tree.unpushed > 0 ? `${count(tree.unpushed, "commit")} not pushed` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** What the old folder holds and what keeps it from being read now. */
export const OldFolderReport = z.object({
  dataDir: z.string(),
  /** Why it can't be read now (its server runs, a newer version used it); null when it can. */
  refusal: z.string().nullable(),
  boards: z.array(OldBoard),
  /** Boards there that a move or migration put on a Cortex already, by name: they don't come again. */
  movedAlready: z.array(z.string()),
  /** Boards there that can't be read, each with why. */
  unreadable: z.array(z.string()),
  machines: z.array(OldMachine),
  worktrees: z.array(OldWorktree),
  /** The GitHub repositories (`owner/name`) its boards were backed up to. That stopped with it, and doesn't come. */
  backups: z.array(z.string()).default([]),
});
export type OldFolderReport = z.infer<typeof OldFolderReport>;

/** A board as it was built on Cortex, from the old folder or a file. */
export const BroughtBoard = z.object({
  id: z.string(),
  name: z.string(),
  /** The board's address here. */
  path: z.string(),
  archived: z.boolean(),
  counts: OldBoard.shape.counts,
  projects: z.array(MigrationProject),
  held: z.array(HeldNote),
  /**
   * Folders not set on this computer's runner, each in a sentence: one that waits for it, gone from here once it is set,
   * or one it refused, with why, to choose in Projects.
   */
  folders: z.array(z.string()),
});
export type BroughtBoard = z.infer<typeof BroughtBoard>;

/** `POST OLD_BOARDS_PATH/bring` and `POST BOARD_FILES_PATH/<id>/import`. */
export const BroughtBoards = z.object({
  boards: z.array(BroughtBoard),
  machines: z.array(OldMachine),
  worktrees: z.array(OldWorktree),
  /** `OldFolderReport.backups`, while Cortex has no backup to GitHub of its own. */
  backups: z.array(z.string()).default([]),
  at: z.string(),
});
export type BroughtBoards = z.infer<typeof BroughtBoards>;

/**
 * `POST OLD_BOARDS_PATH/bring`'s body, which may be empty. `replaceStarter`: the bring the app's first run asked for, which
 * takes the place of the starter board Cortex made at its first start, while nothing was ever done on it: the brought
 * boards keep their names, and the first of them is the one the app opens.
 */
export const BringOldInput = z.object({ replaceStarter: z.boolean().default(false) });
export type BringOldInput = z.infer<typeof BringOldInput>;

/** `GET OLD_BOARDS_PATH`. */
export const OldBoardsView = z.discriminatedUnion("found", [
  /**
   * No old folder on this Cortex's computer, or this Cortex can't read one (it runs elsewhere); or it is gone, and its
   * bring left nothing to do by hand, or was dismissed (`POST OLD_BOARDS_PATH/dismiss`).
   */
  z.object({ found: z.literal(false), dataDir: z.string().nullable() }),
  z.object({
    found: z.literal(true),
    report: OldFolderReport,
    /** The last time its boards were brought here; until they are, null. */
    brought: BroughtBoards.nullable(),
    /**
     * The folder is gone (removed here, or by hand) after its boards were brought, and something is left to do by hand:
     * only what they brought shows, until it is dismissed.
     */
    removed: z.boolean(),
    /**
     * What removing the old folder now would lose, each in a sentence: a board that couldn't be read, one deleted here
     * since it was brought, changes made on the old board since. Empty when it loses nothing that isn't here.
     */
    warnings: z.array(z.string()),
  }),
]);
export type OldBoardsView = z.infer<typeof OldBoardsView>;

/**
 * `POST OLD_BOARDS_PATH/remove`: the folder's path typed again, as it is deleted for good, and the view's `warnings` the
 * owner was shown. One they weren't shown refuses it.
 */
export const RemoveOldFolderInput = z.object({
  typed: z.string().trim().min(1).max(1024),
  warned: z.array(z.string().max(2000)).max(200).default([]),
});
export type RemoveOldFolderInput = z.infer<typeof RemoveOldFolderInput>;

/**
 * `POST OLD_BOARDS_PATH/dismiss`: each board's `folders` as the owner was shown them, by its id, as two boards can
 * have the same line. The sweep may have put a refusal there since: one they weren't shown refuses it.
 */
export const DismissOldBoardsInput = z.object({
  shown: z.record(z.string(), z.array(z.string().max(10_000)).max(5000)).default({}),
});
export type DismissOldBoardsInput = z.infer<typeof DismissOldBoardsInput>;

/** The path typed again is the folder's, ignoring spaces around it and a slash at its end. */
export function typedPathMatches(typed: string, dir: string): boolean {
  const plain = (path: string) => path.trim().replace(/[\\/]+$/, "");
  return plain(typed) !== "" && plain(typed) === plain(dir);
}

/** Where Cortex brings boards in, exports and imports board files: what the terminal, the desktop app and errors name. */
export const BOARDS_SETTINGS_PLACE = "Settings › Boards";

/** The line that brings in the old boards, as a path under a board's page: where the desktop's first run goes. */
export const OLD_BOARDS_SETTINGS_PATH = "settings/boards#server.boards.old";

/**
 * The `from` the desktop's first run puts on `OLD_BOARDS_SETTINGS_PATH` when the owner ticked Bring in my old boards:
 * that line's bring then takes the place of the untouched starter board (`BringOldInput.replaceStarter`).
 */
export const FIRST_RUN_FROM = "first-run";

/** `OLD_BOARDS_SETTINGS_PATH` as the first run opens it, marked `FIRST_RUN_FROM`. */
export const OLD_BOARDS_FIRST_RUN_PATH = OLD_BOARDS_SETTINGS_PATH.replace("#", `?from=${FIRST_RUN_FROM}#`);

/** The command a machine joins a Cortex with. */
export const rejoinCommand = (cortexUrl: string | null): string =>
  `${SERVER_LAUNCHER_NAME} connect ${cortexUrl ?? "<Cortex's address>"} <code>`;

// --- The board file ---

/**
 * A board file is one header line of JSON (`BoardFileHeader`), then, for each board in the header's order, its dump's
 * bytes and each of its images' bytes, in the order the header lists them. Every piece has its length and SHA-256 in
 * the header, so it is read and written as a stream and checked piece by piece, and a file cut short or with anything
 * after its last piece is refused.
 */
export const BOARD_FILE_FORMAT = "boards";
/** The version this build writes and reads. A file of a higher one was written by a newer version. */
export const BOARD_FILE_VERSION = 1;
/** The file's extension. */
export const BOARD_FILE_EXTENSION = ".boards";
/** The longest header line: thousands of images are a few hundred KB. */
export const BOARD_FILE_MAX_HEADER_BYTES = 16 * 1024 * 1024;
/** The most boards one file carries. */
export const BOARD_FILE_MAX_BOARDS = 50;
/** The largest file an import takes. */
export const BOARD_FILE_MAX_BYTES = 8 * 1024 * 1024 * 1024;
/** The most images of one board. */
export const BOARD_FILE_MAX_IMAGES = 100_000;

/** Where a file's boards were read from: an old data folder, or a Cortex's boards. */
export const BoardFileSource = z.enum(["old-folder", "cortex"]);
export type BoardFileSource = z.infer<typeof BoardFileSource>;

export const BoardFileBoard = z.object({
  name: z.string().trim().min(1).max(60),
  color: LabelHue,
  archived: z.boolean(),
  /** What it holds, to show before anything is uploaded. Files of before these were written have neither. */
  counts: z.object({ tasks: z.number().int().min(0), projects: z.number().int().min(0) }).optional(),
  /** Sail is on for it, so adding it pauses Sail. */
  sail: z.boolean().optional(),
  /** The board's dump, with `MigrationExtras` under `migration`, as JSON. */
  dump: z.object({ bytes: z.number().int().min(1).max(MOVE_MAX_DUMP_BYTES), sha256: Sha256Hex }),
  images: z.array(MoveImage).max(BOARD_FILE_MAX_IMAGES),
  /** Each project's folder on the computer it was written on, for that computer's runner on Cortex. */
  folders: z.array(z.object({ projectId: z.string().min(1).max(100), folder: z.string().min(1).max(1024) })).max(1000),
  /** Tasks a machine held, in a sentence each, as the reader said them. */
  held: z.array(z.string().max(500)).max(1000),
  /** The same notes, with each task as data. `held` stays for the versions that read only it, and files of theirs have no other. */
  heldNotes: z
    .array(
      z.union([
        HeldTask.extend({
          task: z.string().max(50),
          title: z.string().max(500),
          machine: z.string().max(200).nullable(),
          prefix: z.string().max(50).nullable(),
          since: z.string().max(40),
        }),
        z.string().max(500),
      ]),
    )
    .max(1000)
    .optional(),
});
export type BoardFileBoard = z.infer<typeof BoardFileBoard>;

export const BoardFileHeader = z.object({
  format: z.literal(BOARD_FILE_FORMAT),
  version: z.literal(BOARD_FILE_VERSION),
  /** Made fresh for each file: importing the same file twice is refused while its boards are here. */
  id: z.string().regex(/^[a-z0-9]{16}$/),
  app: z.string().max(100),
  appVersion: z.string().max(100),
  createdAt: z.string().max(40),
  from: BoardFileSource,
  /** The computer it was written on, by name. */
  computer: z.string().max(100).nullable(),
  /** The installs of that computer's runners: the folders are on whichever of them is one of Cortex's machines. */
  runners: z.array(z.string().min(1).max(100)).max(8),
  machines: z.array(OldMachine).max(1000),
  worktrees: z.array(OldWorktree).max(1000),
  /** `OldFolderReport.backups`. Files of before this was written have none. */
  backups: z.array(z.string().max(300)).max(BOARD_FILE_MAX_BOARDS).default([]),
  boards: z.array(BoardFileBoard).min(1).max(BOARD_FILE_MAX_BOARDS),
});
export type BoardFileHeader = z.infer<typeof BoardFileHeader>;

/** The bytes after a header's line: each board's dump and images. */
export const boardFileBodyBytes = (header: Pick<BoardFileHeader, "boards">): number =>
  header.boards.reduce((sum, b) => sum + b.dump.bytes + b.images.reduce((n, i) => n + i.bytes, 0), 0);

/**
 * A header line as read, before its fields are checked: a newer version's file says so rather than that it is damaged.
 * Throws with a sentence for the owner.
 */
export function parseBoardFileHeader(line: string): BoardFileHeader {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(
      `This isn't a board file: download one from a board's menu in ${BRAND.name}'s ${BOARDS_SETTINGS_PLACE}`,
    );
  }
  const shape = z.object({ format: z.string(), version: z.number() }).safeParse(value);
  if (!shape.success || shape.data.format !== BOARD_FILE_FORMAT) {
    throw new Error(
      `This isn't a board file: download one from a board's menu in ${BRAND.name}'s ${BOARDS_SETTINGS_PLACE}`,
    );
  }
  if (shape.data.version > BOARD_FILE_VERSION) {
    throw new Error(`A newer version of ${BRAND.name} wrote this file. Update this Cortex, then import it again.`);
  }
  const header = BoardFileHeader.safeParse(value);
  if (!header.success) throw new Error("The board file is damaged: its header can't be read");
  return header.data;
}

/** A file name for boards: `<id>-<board, or boards>-<date>.boards`. */
export function boardFileName(names: readonly string[], at: Date): string {
  const slug =
    names.length === 1
      ? names[0]!
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 40) || "board"
      : "boards";
  return `${BRAND.id}-${slug}-${at.toISOString().slice(0, 10)}${BOARD_FILE_EXTENSION}`;
}

/** `POST BOARD_FILES_PATH`: a file to upload, by its size. */
export const StartBoardUpload = z.object({
  bytes: z.number().int().min(2).max(BOARD_FILE_MAX_BYTES),
  name: z.string().max(300).default(""),
});
export type StartBoardUpload = z.infer<typeof StartBoardUpload>;

/** The upload, and the parts it still needs. */
export const BoardUpload = z.object({
  id: z.string().regex(/^[a-z0-9]{16}$/),
  parts: z.number().int().min(1),
  missing: z.array(z.number().int()),
});
export type BoardUpload = z.infer<typeof BoardUpload>;

// The words of bringing boards in, the same on Cortex's page and at the terminal.

/** What one board brought, in a line. */
export function broughtBoardLine(board: Pick<BroughtBoard, "name" | "counts" | "archived">): string {
  const { tasks, projects, images } = board.counts;
  return `${board.name}${board.archived ? " (archived)" : ""}: ${tasks} task${tasks === 1 ? "" : "s"}, ${projects} project${
    projects === 1 ? "" : "s"
  }, ${images} image${images === 1 ? "" : "s"}`;
}

/** What a folder's report says stands in the way, or that there is nothing to bring. */
export function oldFolderSummary(report: OldFolderReport): string {
  if (report.refusal) return report.refusal;
  if (report.boards.length === 0) {
    return report.movedAlready.length > 0
      ? "Every board there is on a Cortex already."
      : "There are no boards there to bring.";
  }
  const n = report.boards.length;
  return `${n} board${n === 1 ? "" : "s"} to bring, with all their history.`;
}
