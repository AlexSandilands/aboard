import { z } from "zod";
import { BRAND } from "./brand.ts";
import { LabelHue } from "./labels.ts";

// The boards of one server (docs/features/boards.md, ADR 0033). Each is a database and folder of its own, at an address
// of its own; an address that names no board is the default board's.

/** The server's boards. Reading is for everybody who may use one; changing them is the owner's. */
export const BOARDS_PATH = "/api/boards";

/** Eight random letters and digits. It is part of an address and names a folder, so nothing else is taken for one. */
export const BOARD_ID_PATTERN = /^[a-z0-9]{8}$/;
export const BoardId = z.string().regex(BOARD_ID_PATTERN);

/** Where a board is opened, and what everything it serves (`/api`, `/mcp`, `/events`, `/fleet`) is under. */
export const boardBasePath = (id: string): string => `/b/${id}`;

/**
 * Takes the board out of a path: `/b/k3f9x2ab/api/tasks` is `/api/tasks` on the board `k3f9x2ab`. `board` is null for a path
 * that names none, which is the default board's.
 */
export function splitBoardPath(pathname: string): { board: string | null; path: string } {
  const [, board, rest] = /^\/b\/([a-z0-9]{8})(\/.*)?$/.exec(pathname) ?? [];
  return board ? { board, path: rest ?? "/" } : { board: null, path: pathname };
}

/** A board's name: how people and agents tell one from another, so no two on a server share one (ignoring case). */
export const BoardName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  // It goes into prompts and tool results, as one line.
  .refine((name) => !/\p{Cc}/u.test(name), "A name is one line");

/** A board as a prompt names it. */
export interface BoardRef {
  id: string;
  name: string;
}

/**
 * A prompt for an agent that reaches the board over the server's one `/mcp`, with which board it is about: another board
 * can have a task of the same number. `board` is null while the server has only one, and the prompt stays as it was.
 * Not for a session started on a connected machine, whose prompt names its task by its uuid.
 */
export function withBoardNote(prompt: string, board: BoardRef | null): string {
  if (!board) return prompt;
  const pass = `pass board: "${board.id}"`;
  if (prompt.includes(pass)) return prompt;
  return (
    `${prompt}\n\nThis is about the board "${board.name}". Its server has other boards too, which number their tasks the ` +
    `same way, so ${pass} on every ${BRAND.id} MCP call.`
  );
}

/**
 * - `open`: it runs.
 * - `archived`: kept as it was, read-only, with nothing running.
 * - `failed`: it should run, but couldn't be opened; `error` says why.
 */
/** Other boards in a sentence: `the board "Side"`, `the boards "Side", "Home"`. */
export const boardsNamed = (names: readonly string[]): string =>
  `the ${names.length === 1 ? "board" : "boards"} ${names.map((name) => `"${name}"`).join(", ")}`;

export const BoardState = z.enum(["open", "archived", "failed"]);
export type BoardState = z.infer<typeof BoardState>;

/** Where a moved board went, as its server's list says. */
export const BoardMove = z.object({
  /** `moving` while the copy is under way, `moved` once the new board is on. */
  state: z.enum(["moving", "moved"]),
  /** The address of the server it moved to, or the name of the machine. */
  to: z.string(),
  at: z.string(),
});
export type BoardMove = z.infer<typeof BoardMove>;

/** The refusal an archived board's changes get once it moved. */
export function movedRefusal(name: string, move: BoardMove): string {
  return move.state === "moving"
    ? `The board "${name}" is being moved to ${move.to}, so nothing on it can be changed until the move ends.`
    : `The board "${name}" moved to ${move.to} on ${move.at.slice(0, 10)}. This copy is read-only: use the board there.`;
}

export const ListedBoard = z.object({
  id: BoardId,
  name: z.string(),
  color: LabelHue,
  state: BoardState,
  /** Why it couldn't be opened; null unless it failed, or is archived and can't be read. */
  error: z.string().nullable(),
  /** The board an address without a board opens. */
  isDefault: z.boolean(),
  createdAt: z.string(),
  /** When something on it last changed, or it was last opened; null while neither has happened. */
  lastUsedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  /** Its tasks, archived ones included and deleted ones not; null when it can't be read. */
  taskCount: z.number().int().nullable(),
  /** The folder it is stored in: on this computer, or on a cloud server's volume. */
  folder: z.string(),
  /** Where it is opened, on this server: `/` for the default board. */
  path: z.string(),
  /** Where it moved to, for a board archived as the whole server moved (ADR 0043). */
  moved: BoardMove.nullable().optional(),
});
export type ListedBoard = z.infer<typeof ListedBoard>;

/** `GET /api/boards`: oldest first. `current` is the board whose address was asked. */
export const BoardList = z.object({
  boards: z.array(ListedBoard),
  current: z.string(),
  /** Whether whoever asked may make, change and delete boards. */
  canManage: z.boolean(),
});
export type BoardList = z.infer<typeof BoardList>;

/** `POST /api/boards` */
export const CreateBoardInput = z.object({ name: BoardName, color: LabelHue });
export type CreateBoardInput = z.infer<typeof CreateBoardInput>;

/** `PATCH /api/boards/:id` */
export const UpdateBoardInput = z.object({ name: BoardName.optional(), color: LabelHue.optional() });
export type UpdateBoardInput = z.infer<typeof UpdateBoardInput>;

/** `DELETE /api/boards/:id`: the board's name as the user typed it. */
export const DeleteBoardInput = z.object({ name: z.string() });
export type DeleteBoardInput = z.infer<typeof DeleteBoardInput>;

/** Whether what was typed is the board's name: every letter of it, though not the spaces around it. */
export const typedBoardName = (typed: string, name: string): boolean => typed.trim() === name;

/** The hues the web app suggests, in an order that keeps them apart: a new board gets the first nobody has, else the next. */
const BOARD_HUES = [210, 150, 25, 275, 330, 180, 85, 355, 250, 55, 300, 125] as const;

export const nextBoardColor = (taken: readonly number[]): number =>
  BOARD_HUES.find((hue) => !taken.includes(hue)) ?? BOARD_HUES[taken.length % BOARD_HUES.length]!;
