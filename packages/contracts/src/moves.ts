import { z } from "zod";
import { BoardId } from "./boards.ts";
import { LabelHue } from "./labels.ts";

// Moving a board between a computer and a Cortex (ADR 0037, docs/features/board-moves.md). The computer starts every
// move and makes every call, as Cortex can't reach it: the owner allows the move on Cortex in a browser, the computer
// trades the answer for a move key, and with it sends the board to Cortex or fetches one from it. The board that leaves
// is archived before anything is copied, and the one that arrives is put on its server's list only once it is whole.

export const MoveDirection = z.enum(["to-cortex", "from-cortex"]);
export type MoveDirection = z.infer<typeof MoveDirection>;

/** Cortex. GET: the question to the owner. POST: their answer. */
export const MOVE_ALLOW_PATH = "/auth/move";
/** Cortex. POST `MoveKeyExchange`: the code and the secret, for the move key (`MoveKey`). */
export const MOVE_KEY_PATH = "/auth/move/key";
/** Cortex: the move API, with the move key as a bearer token. `/moves/<id>/…` */
export const MOVES_PATH = "/moves";
/** Cortex, open: whether it moves boards, and which schema it reads (`MoveHello`). */
export const MOVE_HELLO_PATH = "/moves/hello";
/** The computer: its moves, for a page of its own. */
export const LOCAL_MOVES_PATH = "/api/moves";
/** The computer: where the owner's browser comes back to with Cortex's answer. */
export const MOVE_ALLOWED_PATH = "/api/moves/allowed";

/** What both sides speak. A Cortex that answers another number is refused, saying which side to update. */
export const MOVE_PROTOCOL = 1;
/** How long a code lasts once the owner said yes: the browser is sent on to the computer at once. */
export const MOVE_CODE_MS = 60_000;
/** How long the key copies for. After that a move that isn't committed is cancelled. */
export const MOVE_COPY_MS = 60 * 60_000;
/** How long the key still finishes or cancels its move, or says where it stands. */
export const MOVE_FINISH_MS = 7 * 24 * 60 * 60_000;
/** The dump travels in pieces of at most this, so a proxy's limit on a body isn't met and a failed one is sent again. */
export const MOVE_PART_BYTES = 4 * 1024 * 1024;
/** The largest dump a move carries. Thousands of tasks are a few MB. */
export const MOVE_MAX_DUMP_BYTES = 256 * 1024 * 1024;
export const MOVE_MAX_PARTS = Math.ceil(MOVE_MAX_DUMP_BYTES / MOVE_PART_BYTES);

const Base64Url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** A move's id, as it goes into paths. */
export const MoveId = z.string().regex(/^[a-z0-9]{16}$/);
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** The query of `GET MOVE_ALLOW_PATH`, and the fields of its form. */
export const MoveAllowRequest = z.object({
  challenge: Base64Url43,
  /** Where the computer's server listens on 127.0.0.1. Only that address is ever sent to. */
  port: z.coerce.number().int().min(1).max(65_535),
  state: Base64Url43,
  computer: z.string().trim().min(1).max(60),
  direction: MoveDirection,
  /** The board on the computer that moves, for a move to Cortex. */
  board: z.string().trim().max(60).default(""),
  /** Whether the old copy is deleted once the new one is checked. */
  deleteOld: z.enum(["0", "1"]).default("0"),
});
export type MoveAllowRequest = z.infer<typeof MoveAllowRequest>;

export const MoveKeyExchange = z.object({ code: z.string().min(1).max(100), secret: Base64Url43 });
export type MoveKeyExchange = z.infer<typeof MoveKeyExchange>;

/** The board a move is about, on the server that answers. */
export const MovedBoard = z.object({ id: BoardId, name: z.string(), color: LabelHue });
export type MovedBoard = z.infer<typeof MovedBoard>;

/** What the owner's yes gives the computer: a key for this one move. */
export const MoveKey = z.object({
  moveId: MoveId,
  key: z.string().min(32).max(100),
  direction: MoveDirection,
  /** Moving from Cortex, the board the owner picked there. */
  board: MovedBoard.nullable(),
  deleteOld: z.boolean(),
  copyUntil: z.string(),
});
export type MoveKey = z.infer<typeof MoveKey>;

/** `GET MOVE_HELLO_PATH`. */
export const MoveHello = z.object({
  protocol: z.number().int(),
  /** The last migration of a board's database there. */
  schemaVersion: z.string(),
});
export type MoveHello = z.infer<typeof MoveHello>;

/** Why a move can't go ahead now. Each names what is in the way, so the owner can deal with it. */
export const BoardMoveRefusalKind = z.enum(["running", "held", "shared-repository", "version", "unreachable"]);
export type BoardMoveRefusalKind = z.infer<typeof BoardMoveRefusalKind>;

export const BoardMoveRefusal = z.object({
  kind: BoardMoveRefusalKind,
  message: z.string(),
  /** What it is about, one line each: tasks, machines, projects. */
  items: z.array(z.string()),
});
export type BoardMoveRefusal = z.infer<typeof BoardMoveRefusal>;

/** An image as a move carries it, by its path in a board's attachments folder: `<task id>/<id>.<extension>`. */
export const MoveImage = z.object({
  path: z.string().regex(/^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,8}$/),
  sha256: Sha256Hex,
  bytes: z.number().int().min(0),
});
export type MoveImage = z.infer<typeof MoveImage>;

/** What a board's copy is made of, so the side that receives it can check it has all of it. */
export const MoveManifest = z.object({
  board: z.object({ name: z.string().trim().min(1).max(60), color: LabelHue }),
  dumpBytes: z.number().int().min(1).max(MOVE_MAX_DUMP_BYTES),
  dumpSha256: Sha256Hex,
  parts: z.number().int().min(1).max(MOVE_MAX_PARTS),
  images: z.array(MoveImage),
  /**
   * Moving to Cortex: the installs of the runners on the computer. A project with no repository becomes the folder on
   * whichever of them is one of Cortex's machines (cortex.md#projects-by-machine-and-folder).
   */
  runners: z.array(z.string().min(1).max(100)).max(8).optional(),
  /** Moving from Cortex: the install of each machine a project's folder is on, by the machine's id there. */
  folderMachines: z
    .array(z.object({ id: z.string().min(1).max(100), instanceId: z.string().min(1).max(100) }))
    .max(1000)
    .optional(),
});
export type MoveManifest = z.infer<typeof MoveManifest>;

/** Where a move stands on Cortex, as the computer asks it. */
export const CortexMoveState = z.enum(["allowed", "exported", "built", "committed", "cancelled"]);
export type CortexMoveState = z.infer<typeof CortexMoveState>;

export const CortexMoveStatus = z.object({
  id: MoveId,
  direction: MoveDirection,
  state: CortexMoveState,
  /** The board on Cortex: the new one moving to it, the one leaving it moving from it. */
  board: MovedBoard.extend({ path: z.string() }).nullable(),
  /** Why it was cancelled. */
  why: z.string().nullable(),
});
export type CortexMoveStatus = z.infer<typeof CortexMoveStatus>;

/** `POST /moves/<id>/export`, moving from Cortex: what to fetch, or why the board can't leave now. */
export const MoveExport = z.union([
  z.object({ ok: z.literal(true), manifest: MoveManifest }),
  z.object({ ok: z.literal(false), refusals: z.array(BoardMoveRefusal) }),
]);
export type MoveExport = z.infer<typeof MoveExport>;

// The computer's side, as its move screen shows it.

/** `GET /api/moves/preview?direction=`: what would move from this board, and what stands in the way now. */
export const MovePreview = z.object({
  board: MovedBoard,
  refusals: z.array(BoardMoveRefusal),
  counts: z.object({ tasks: z.number().int(), projects: z.number().int(), images: z.number().int() }),
  /** Images the board has a row for but no file: they can't be moved. */
  missingImages: z.number().int(),
  /** Moving to Cortex: projects with no repository, which agents there can only name by id. */
  withoutRepository: z.array(z.object({ id: z.string(), title: z.string() })),
  /** The Cortex address this computer knows of, to offer. */
  cortexUrl: z.string().nullable(),
});
export type MovePreview = z.infer<typeof MovePreview>;

/** `POST /api/moves`. */
export const StartMoveInput = z.object({
  cortexUrl: z.string().trim().min(1).max(300),
  direction: MoveDirection,
  deleteOld: z.boolean().default(false),
});
export type StartMoveInput = z.infer<typeof StartMoveInput>;

/**
 * - `allowing`: waiting for the owner's yes in the browser.
 * - `checking`, `backing-up`, `archiving`, `copying`, `building`, `committing`, `finishing`: under way.
 * - `waiting`: Cortex can't be reached; it is asked again.
 * - `done`, `failed`, `cancelled`: over.
 */
export const MoveStage = z.enum([
  "allowing",
  "checking",
  "backing-up",
  "archiving",
  "copying",
  "building",
  "committing",
  "finishing",
  "waiting",
  "done",
  "failed",
  "cancelled",
]);
export type MoveStage = z.infer<typeof MoveStage>;

export const isMoveOver = (stage: MoveStage): boolean =>
  stage === "done" || stage === "failed" || stage === "cancelled";

/** A move as the computer's move screen shows it. */
export const MoveView = z.object({
  id: MoveId,
  direction: MoveDirection,
  cortexUrl: z.string(),
  /** The board that moves, as it was named where it was. Moving from Cortex, unknown until the owner picks it. */
  boardName: z.string().nullable(),
  deleteOld: z.boolean(),
  stage: MoveStage,
  /**
   * Moving to Cortex, a move that failed with the board here still archived for it: Cortex couldn't be told, so it may
   * have the board. The owner turns this one back on under Boards if it doesn't.
   */
  archivedHere: z.boolean(),
  /** Parts copied of all there are, while copying. */
  progress: z.object({ done: z.number().int(), total: z.number().int() }).nullable(),
  error: z.string().nullable(),
  refusals: z.array(BoardMoveRefusal),
  /** Where the board is now, once the move is done. */
  newBoard: z.object({ name: z.string(), url: z.string() }).nullable(),
  /** What became of the copy it left: archived, deleted, or archived still because deleting it was refused (`oldNote`). */
  old: z.enum(["archived", "deleted"]).nullable(),
  oldNote: z.string().nullable(),
  /** A board made here because the server had none left that runs. */
  madeBoard: z.object({ name: z.string(), path: z.string() }).nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type MoveView = z.infer<typeof MoveView>;

/** `POST /api/moves`: the move, and the address the owner opens to allow it. */
export const StartedMove = z.object({ move: MoveView, allowUrl: z.string() });
export type StartedMove = z.infer<typeof StartedMove>;

/** What a move leaves behind, for the move screen and the result. */
export const NOT_MOVED = [
  "Sail's run history",
  "Notifications in the inbox",
  "Connected machines: add them to the new board again",
  "Devices and sign-ins",
  "This server's own settings: the backup setup, the T3 Code token, folders on this computer",
] as const;
