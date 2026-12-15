import { z } from "zod";
import { BoardId, CreateBoardInput, ListedBoard, UpdateBoardInput } from "./boards.ts";

// The boards on a machine's own computer (ADR 0038): the desktop app's, or those of the local server the machine's
// service runs. The machine reports them, and the owner manages them from the server it works for.

/**
 * `GET /fleet/boards`: the boards on the machine's computer. `POST` makes one (`CreateBoardInput`); under
 * `/fleet/boards/:id`, `PATCH` changes one (`UpdateBoardInput`), `POST …/archive` and `POST …/restore` archive and restore
 * it, and `DELETE` deletes it (`DeleteBoardInput`). Each answers with the boards as they are then.
 */
export const FLEET_BOARDS_PATH = "/fleet/boards";

/** A board on the machine's computer, as the machine reports it. */
export const MachineLocalBoard = ListedBoard.pick({
  id: true,
  name: true,
  color: true,
  state: true,
  error: true,
  isDefault: true,
  createdAt: true,
  lastUsedAt: true,
  archivedAt: true,
  taskCount: true,
  moved: true,
});
export type MachineLocalBoard = z.infer<typeof MachineLocalBoard>;

/** What the machine answers about its boards. */
export const MachineBoardsReport = z.object({
  /** Null while no server with boards runs on that computer: the desktop app is closed, and the service has none. */
  boards: z.array(MachineLocalBoard).nullable(),
});
export type MachineBoardsReport = z.infer<typeof MachineBoardsReport>;

/** The boards on a machine's computer, as the server last heard of them. */
export const MachineLocalBoards = z.object({
  boards: z.array(MachineLocalBoard),
  /** When the machine said so. */
  at: z.string(),
  /**
   * Whether they can be changed now: the machine is connected, can manage them, and their server runs. False shows the
   * last report, greyed.
   */
  live: z.boolean(),
  /** Why they can't be changed now, in a sentence; null when they can. */
  why: z.string().nullable(),
});
export type MachineLocalBoards = z.infer<typeof MachineLocalBoards>;

/**
 * `POST /api/fleet/:id/local-boards`: a change the owner makes to a board on the machine's computer, which the machine
 * makes there by its own rules. A board to delete is named as the user typed it, which the machine checks. Answers with
 * the machine.
 */
export const LocalBoardChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), board: CreateBoardInput }),
  z.object({ action: z.literal("update"), boardId: BoardId, board: UpdateBoardInput }),
  z.object({ action: z.literal("archive"), boardId: BoardId }),
  z.object({ action: z.literal("restore"), boardId: BoardId }),
  z.object({ action: z.literal("delete"), boardId: BoardId, name: z.string() }),
]);
export type LocalBoardChange = z.infer<typeof LocalBoardChange>;
