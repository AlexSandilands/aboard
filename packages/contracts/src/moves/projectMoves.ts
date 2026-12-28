import { z } from "zod";
import { BoardId, CreateBoardInput } from "../boards.ts";
import type { MovedFrom } from "../schemas.ts";
import { taskLabel, type NumberedTask } from "../taskNumbers.ts";

// Moving a project to another board of the same server (ADR 0040, docs/features/project-moves.md). The project goes with
// every task and what they have; the board it leaves keeps a pointer for each task, and nothing else. What single tasks
// move with is in taskMoves.ts; the refusals, lost links, new numbers and pointers here are both kinds'.

/** The owner's: `POST …/preview` and `POST` (the move itself), on the board the project is on. */
export const PROJECT_MOVES_PATH = "/api/project-moves";
/**
 * `GET ?address=`: the projects of a repository on this server's other boards (RepositoryElsewhere[]), so a project keyed
 * by a folder whose folder has gained that remote can be moved to the board that has it. The owner's.
 */
export const REPOSITORY_ELSEWHERE_PATH = `${PROJECT_MOVES_PATH}/repository`;
/** `GET`: the tasks that moved away from this board, and where each is now (MovedAwayNow[]). */
export const MOVED_TASKS_PATH = "/api/moved-tasks";

export const ProjectMoveRefusalKind = z.enum([
  "running",
  "held",
  "general",
  "board",
  "same-board",
  "tasks-there",
  "into",
  "moving",
  // Only for single tasks: an epic, and a task that is archived or in the trash.
  "epic",
  "put-away",
]);
export type ProjectMoveRefusalKind = z.infer<typeof ProjectMoveRefusalKind>;

export const ProjectMoveRefusal = z.object({
  kind: ProjectMoveRefusalKind,
  message: z.string(),
  /** What it is about, one line each: tasks, machines, boards. */
  items: z.array(z.string()),
});
export type ProjectMoveRefusal = z.infer<typeof ProjectMoveRefusal>;

/** Where the project goes: a board of this server, or a new one made for it. */
export const ProjectMoveTo = z.union([z.object({ board: BoardId }), z.object({ newBoard: CreateBoardInput })]);
export type ProjectMoveTo = z.infer<typeof ProjectMoveTo>;

export const ProjectMovePreviewInput = z.object({
  projectId: z.string().min(1).max(100),
  /** Null: a new board, which has nothing yet. */
  board: BoardId.nullable(),
  /** The project on that board to put the tasks into, when the owner chose that. */
  into: z.string().min(1).max(100).nullable().default(null),
});
export type ProjectMovePreviewInput = z.infer<typeof ProjectMovePreviewInput>;

export const ProjectMoveInput = z.object({
  projectId: z.string().min(1).max(100),
  to: ProjectMoveTo,
  into: z.string().min(1).max(100).nullable().default(null),
});
export type ProjectMoveInput = z.infer<typeof ProjectMoveInput>;

/** Why a project there may be the same one. */
export const SameProjectWhy = z.enum(["id", "repository"]);
export type SameProjectWhy = z.infer<typeof SameProjectWhy>;

/** A link between a task that moves and one that stays, which the move drops. */
export const LostLink = z.object({
  /** `epic`: the task's epic, which a task leaves when it moves without it. */
  kind: z.enum(["blocks", "blocked-by", "closed-by", "closes", "epic"]),
  /** `#12 Title` of the task that moves, and of the one that stays. */
  task: z.string(),
  other: z.string(),
  otherProject: z.string(),
});
export type LostLink = z.infer<typeof LostLink>;

/** A task whose number is taken on the other board, with the one it gets there. */
export const RenumberedTask = z.object({
  taskId: z.string(),
  title: z.string(),
  from: z.string(),
  to: z.string(),
  /** It was on that board before, and gets the number it had there. */
  back: z.boolean(),
});
export type RenumberedTask = z.infer<typeof RenumberedTask>;

export const ProjectMovePreview = z.object({
  project: z.object({ id: z.string(), title: z.string() }),
  from: z.object({ id: BoardId, name: z.string() }),
  /** Null for a new board. */
  to: z.object({ id: BoardId, name: z.string() }).nullable(),
  /** Empty when it can move now. */
  refusals: z.array(ProjectMoveRefusal),
  counts: z.object({
    tasks: z.number().int(),
    epics: z.number().int(),
    archived: z.number().int(),
    deleted: z.number().int(),
    images: z.number().int(),
    recurring: z.number().int(),
  }),
  /** Images the board has a row for but no file: their rows move, still without one. */
  missingImages: z.number().int(),
  lostLinks: z.array(LostLink),
  /** Tasks that lose a blocker that isn't done, and so their Sail flag. */
  sailFlagsOff: z.array(z.string()),
  /** Tasks whose number is taken there, with the one each gets. */
  renumbered: z.array(RenumberedTask),
  /** A project there that may be this one. `required`: the tasks can only go into it. */
  existing: z.object({ id: z.string(), title: z.string(), why: SameProjectWhy, required: z.boolean() }).nullable(),
  /** What the other board is given because it lacks it: label colours. */
  copied: z.object({ labels: z.array(z.string()) }),
  /** What is switched off there: its recurring tasks, its own Sail switches. */
  switchedOff: z.object({ recurring: z.number().int(), switches: z.number().int() }),
  /** Tasks a machine holds, which are taken back first. */
  takenBack: z.array(z.string()),
});
export type ProjectMovePreview = z.infer<typeof ProjectMovePreview>;

export const ProjectMoveResult = z.object({
  moveId: z.string(),
  board: z.object({ id: BoardId, name: z.string(), path: z.string() }),
  /** The project the tasks are in there: their own, or the one they were put into. */
  projectId: z.string(),
  tasks: z.number().int(),
  renumbered: z.number().int(),
  images: z.object({ copied: z.number().int(), missing: z.number().int() }),
  /**
   * The project's folder on each machine that had one: chosen again there, or why not. `note` also says when the
   * machine couldn't forget it for the board it left (an older version, say), even when `done`.
   */
  folders: z.array(z.object({ machine: z.string(), done: z.boolean(), note: z.string().nullable() })),
});
export type ProjectMoveResult = z.infer<typeof ProjectMoveResult>;

/** What a board keeps of a task that moved away: where to find it now. */
export const MovedAway = z.object({
  taskId: z.string(),
  number: z.number().int(),
  numberPrefix: z.string(),
  title: z.string(),
  board: z.object({ id: BoardId, name: z.string() }),
  toNumber: z.number().int(),
  toNumberPrefix: z.string(),
  at: z.string(),
  /** It moved without its project, which stayed (ADR 0059). */
  alone: z.boolean().optional(),
});
export type MovedAway = z.infer<typeof MovedAway>;

/** A task that moved away, and where it is now: the board that has it, its number there and the page that opens it. */
export const MovedAwayNow = z.object({
  pointer: MovedAway,
  /** Null when the board that has it now can't be read (archived, deleted). */
  now: z
    .object({
      boardId: BoardId,
      boardName: z.string(),
      taskId: z.string(),
      number: z.number().int(),
      numberPrefix: z.string(),
      path: z.string(),
    })
    .nullable(),
  /**
   * The walk stopped at a board on the list that can't be read: it may have the task, so where it is isn't known. Unset
   * when it ended at no board, or a deleted one.
   */
  unreadable: z.boolean().optional(),
});
export type MovedAwayNow = z.infer<typeof MovedAwayNow>;

/** What a NOT_FOUND for a task that moved away carries in its details, for the web app to lead on. */
export const MovedAwayDetails = z.object({ movedAway: MovedAwayNow });

const moved = ({ alone }: { alone?: boolean | undefined }): string => (alone ? "moved" : "moved with its project");

/**
 * Why a number or link names no task here: where the task went, by where it is now when that board can be read.
 * "#12 moved with its project to the board "Personal", where it is #57.", or "#12 moved to the board …" for one that
 * moved alone.
 */
export function movedAwayMessage({ pointer, now }: MovedAwayNow): string {
  const was = taskLabel(pointer);
  if (!now) return movedAwayText(pointer);
  return `${was} ${moved(pointer)} to the board "${now.boardName}", where it is ${taskLabel(now)}.`;
}

/** "#12 moved with its project to the board "Personal", as #57, on 2026-12-15." */
export function movedAwayText(pointer: MovedAway): string {
  const was = taskLabel(pointer);
  const now: NumberedTask = { number: pointer.toNumber, numberPrefix: pointer.toNumberPrefix };
  return `${was} ${moved(pointer)} to the board "${pointer.board.name}", as ${taskLabel(now)}, on ${pointer.at.slice(0, 10)}.`;
}

/** A renumbered task's old number, short: "was #12 on Main", or "was #E7" for one a migration renumbered. */
export const movedFromText = (from: MovedFrom): string =>
  from.sameBoard ? `was ${taskLabel(from)}` : `was ${taskLabel(from)} on ${from.board}`;

/** "Was #12 on the board "Main" until it moved here with its project on 2026-12-15." */
export const movedFromLine = (from: MovedFrom): string =>
  from.sameBoard
    ? `Was ${taskLabel(from)}, a machine's number on the board "${from.board}", until the board moved into Cortex on ${from.at.slice(0, 10)}; ${taskLabel(from)} still finds it.`
    : `Was ${taskLabel(from)} on the board "${from.board}" until it moved here${from.alone ? "" : " with its project"} on ${from.at.slice(0, 10)}.`;

/** A project of a repository on another board of the server. */
export const RepositoryElsewhere = z.object({
  board: z.object({ id: BoardId, name: z.string() }),
  project: z.object({ id: z.string(), title: z.string() }),
});
export type RepositoryElsewhere = z.infer<typeof RepositoryElsewhere>;
