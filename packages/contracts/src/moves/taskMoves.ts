import { z } from "zod";
import { BoardId } from "../boards.ts";
import { LostLink, ProjectMoveRefusal, RenumberedTask, SameProjectWhy } from "./projectMoves.ts";

// Moving single tasks to another board of the same server (ADR 0059, docs/features/project-moves.md#moving-single-tasks).
// Each goes into a project the other board already has, and its own project stays where it is.

/** The owner's: `POST …/preview` and `POST` (the move itself), on the board the tasks are on. */
export const TASK_MOVES_PATH = "/api/task-moves";

/** How many tasks go in one move. */
export const TASK_MOVE_MAX = 500;

const Id = z.string().min(1).max(100);

export const TaskMoveInput = z.object({
  /** The tasks' ids, not their numbers. */
  taskIds: z.array(Id).min(1).max(TASK_MOVE_MAX),
  board: BoardId,
  /**
   * The project there each source project's tasks go into, by the source project's id, where the owner chose one. One
   * left out goes into its match.
   */
  into: z.record(Id, Id).default({}),
});
export type TaskMoveInput = z.infer<typeof TaskMoveInput>;

/** The move itself: what was asked for, with the preview's `assigned` the owner confirmed. */
export const TaskMoveRequest = TaskMoveInput.extend({ assigned: z.string().max(100) });
export type TaskMoveRequest = z.infer<typeof TaskMoveRequest>;

/** Why a project there is the one a project's tasks go into unless the owner says otherwise. */
export const TaskMoveMatchWhy = z.enum([...SameProjectWhy.options, "general"]);
export type TaskMoveMatchWhy = z.infer<typeof TaskMoveMatchWhy>;

const NamedProject = z.object({ id: z.string(), title: z.string() });

export const TaskMovePreview = z.object({
  from: z.object({ id: BoardId, name: z.string() }),
  /** Null when that board can't take them (`refusals` says why). */
  to: z.object({ id: BoardId, name: z.string() }).nullable(),
  /** The tasks that move, `#12 Title` each. */
  tasks: z.array(z.string()),
  /** What stands in the way. Empty when they can move, once every project has one to go into. */
  refusals: z.array(ProjectMoveRefusal),
  /** The projects the tasks are in now, with the one there they go into: null while the owner has to pick it. */
  projects: z.array(
    NamedProject.extend({
      tasks: z.number().int(),
      into: NamedProject.nullable(),
      match: NamedProject.extend({ why: TaskMoveMatchWhy }).nullable(),
    }),
  ),
  /** The projects there that tasks can go into. */
  targets: z.array(NamedProject),
  /**
   * Says which project each task leaves and goes into, and the target branch it loses: the move is refused when that is
   * different by then.
   */
  assigned: z.string(),
  images: z.number().int(),
  /** Images the board has a row for but no file: their rows move, still without one. */
  missingImages: z.number().int(),
  lostLinks: z.array(LostLink),
  /** Tasks that move and were flagged for Sail: their flag goes off. */
  sailOff: z.array(z.string()),
  /** Tasks that stay and lose a blocker that isn't done, and so their Sail flag. */
  sailFlagsOff: z.array(z.string()),
  /** Tasks (`#12 Title`) that lose their target branch, as the project they go into isn't of the same repository. */
  branchesCleared: z.array(z.object({ task: z.string(), branch: z.string() })),
  /** Tasks whose machine can't run the project they go into, which follow that project's choice instead. */
  machinesCleared: z.array(z.string()),
  /** Tasks whose number is taken there, with the one each gets. */
  renumbered: z.array(RenumberedTask),
  /** Tasks a machine holds, which are taken back first. */
  takenBack: z.array(z.string()),
});
export type TaskMovePreview = z.infer<typeof TaskMovePreview>;

export const TaskMoveResult = z.object({
  moveId: z.string(),
  board: z.object({ id: BoardId, name: z.string(), path: z.string() }),
  /** Each task that moved, with its number before and after (`#12`). */
  tasks: z.array(z.object({ taskId: z.string(), title: z.string(), from: z.string(), to: z.string() })),
  images: z.object({ copied: z.number().int(), missing: z.number().int() }),
});
export type TaskMoveResult = z.infer<typeof TaskMoveResult>;
