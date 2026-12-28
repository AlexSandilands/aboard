import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  attachmentExtension,
  isAttachmentPathId,
  linkedAgents,
  taskLabel,
  type MovedAwayNow,
  type ProjectMoveInput,
  type ProjectMovePreview,
  type ProjectMovePreviewInput,
  type ProjectMoveRefusal,
  type ProjectMoveResult,
  type RenumberedTask,
  type RepositoryElsewhere,
  type TaskMoveInput,
  type TaskMovePreview,
  type TaskMoveRequest,
  type TaskMoveResult,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { BoardHost } from "../boards/host.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import type { ProjectMoveRecord } from "../db/repos/projectMoves.ts";
import { AppError } from "../errors.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { collectProject, collectTasks, named, type MovingRows, type Row } from "./collect.ts";
import { pointerOf, pointersById } from "./pointers.ts";
import {
  flaggedTasks,
  flagsOff,
  generalOf,
  lostLinks,
  openProjects,
  planMove,
  planRefusals,
  taskTargets,
  type MovePlan,
  type NumberChoice,
  type PlanOptions,
  type TaskTarget,
} from "./plan.ts";
import { loadInto, removeFrom, switchesTurned, type MoveSides } from "./write.ts";

// Moving a project (ADR 0040), or single tasks without theirs (ADR 0059), to another board of this server
// (docs/features/project-moves.md). Both go the same way (`carryOut`). The server's journal says which moves were started; each board's own record (`project_moves`) says how far one got, which is what a start
// after a crash goes by.

type BoardContext = AppContext & { db: Db };

/** Where a move stops in a test, as if the process died there: nothing after it runs, nothing is undone. */
export type MovePoint = "started" | "images" | "loaded" | "removed";

export class SimulatedCrash extends Error {}

export interface ProjectMoves {
  preview(fromBoard: string, input: ProjectMovePreviewInput): ProjectMovePreview;
  move(fromBoard: string, input: ProjectMoveInput, opts?: { actor?: string }): Promise<ProjectMoveResult>;
  /** The same for single tasks, which go into projects the other board has. */
  previewTasks(fromBoard: string, input: TaskMoveInput): TaskMovePreview;
  moveTasks(fromBoard: string, input: TaskMoveRequest, opts?: { actor?: string }): Promise<TaskMoveResult>;
  /** At start, before the boards run: finishes or undoes each move the journal hasn't closed. */
  recover(): void;
  /**
   * Before a board opened again starts its work: what an unfinished move left on it is read-only as before. The locks
   * live in the services of a board, which are new then.
   */
  holdUnfinished(board: string): void;
  /**
   * Where a task that moved away from `board` is now, following it when it moved on again; null when
   * `ref` (an id, or a number) names no task that moved away from there.
   */
  whereIs(board: string, ref: string): MovedAwayNow | null;
  /** Every task that moved away from `board`, and where each is now. */
  movedAway(board: string): MovedAwayNow[];
  /** The project of the repository at `address` on each other board that runs, an active one first. */
  repositoryElsewhere(board: string, address: string): RepositoryElsewhere[];
}

const IN = "IN (SELECT value FROM json_each(?))";
const ACTOR = "user";
/** How long a move waits for machines to answer that they stopped work on tasks they lost, each time it asks. */
const SETTLE_WITHIN_MS = 20_000;

/** How a message names the tasks that move, and what moves: a project's, or tasks picked by themselves. */
const words = ({ whole, taskIds }: Pick<MovingRows, "whole" | "taskIds">) =>
  whole || taskIds.size === 1
    ? { some: whole ? "some of its tasks" : "the task", tasks: whole ? "its tasks" : "the task", it: "it" }
    : { some: "some of these tasks", tasks: "these tasks", it: "them" };
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const untoldAway = (rows: MovingRows) => {
  const { some, it } = words(rows);
  return `Machines that lost ${some} haven't been told to stop yet, and can't be reached now. Move ${it} once they're connected, or remove a machine that is gone for good under Settings → Cortex, which forgets what it was still to be told.`;
};
const untoldSlow = (rows: MovingRows) =>
  `Machines that lost ${words(rows).some} are still being told to stop, and haven't answered yet. Try again shortly.`;
const untoldAfter = (rows: MovingRows) => {
  const { tasks, it } = words(rows);
  const [were, their] = tasks === "the task" ? ["was", "its machine"] : ["were", "their machines"];
  return `${capital(tasks)} ${were} taken back from ${their}, which ${tasks === "the task" ? "is" : "are"} still being told to stop and ${tasks === "the task" ? "hasn't" : "haven't"} answered yet. Move ${it} again once they have.`;
};

/** What moves, as the start of a sentence: `"App" is`, `"#12 Ship" is`, `3 tasks are`. */
const movingIs = (title: string, taskIds: readonly string[] | null) =>
  taskIds !== null && taskIds.length !== 1 ? `${title} are` : `"${title}" is`;

/** What `carryOut` needs to know of a move, beside its two boards. */
interface Move {
  /** Reads what moves, as it is now. */
  collect: (db: Db) => MovingRows;
  /** How its tasks are put on the other board, and what of that stands in the way. */
  options: (
    from: BoardContext,
    to: BoardContext,
    rows: MovingRows,
    toName: string,
  ) => {
    options: Pick<PlanOptions, "into" | "targets" | "mayRunOn">;
    refusals: ProjectMoveRefusal[];
  };
  /** Whether the plan is still the one the owner confirmed; asked when nothing else stands in the way. */
  confirmed?: (rows: MovingRows, plan: MovePlan, toName: string) => ProjectMoveRefusal[];
  to: ProjectMoveInput["to"];
}

export function createProjectMoves(
  host: BoardHost,
  deps: { log?: Logger; crash?: (point: MovePoint) => void; settleWithinMs?: number } = {},
): ProjectMoves {
  const log = deps.log ?? console;
  const settleWithin = deps.settleWithinMs ?? SETTLE_WITHIN_MS;
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work, work);
    queue = result.catch(() => undefined);
    return result;
  };
  const crashAt = (point: MovePoint) => deps.crash?.(point);

  const recordOf = (id: string) => host.store.boards.get(id);
  /** A board a move may use: on the list, running. Throws CONFLICT naming why not. */
  const openBoard = (id: string, what: "from" | "to"): { ctx: BoardContext; name: string } => {
    const record = recordOf(id);
    if (!record) throw new AppError("NOT_FOUND", `There's no board ${id} on this server`);
    const ctx = host.moving.contextOf(id);
    if (record.archivedAt !== null || !ctx) {
      const state = record.archivedAt !== null ? "archived" : "can't be opened";
      throw new AppError(
        "CONFLICT",
        what === "from"
          ? `"${record.name}" ${state}, so nothing can be moved from it`
          : `"${record.name}" ${state}. Restore it first, or choose another board.`,
      );
    }
    return { ctx, name: record.name };
  };

  /** Agents at work for the tasks, or for the project that moves itself, with the task and where. */
  const running = (ctx: BoardContext, rows: MovingRows): string[] => {
    const { services } = ctx;
    const projectId = rows.whole ? String(rows.projects[0]!.id) : null;
    const now = Date.now();
    const moving =
      projectId !== null
        ? services.tasks.summaries({ projectId })
        : rows.rows.tasks.filter((t) => t.deleted_at === null).map((t) => services.tasks.summary(String(t.id)));
    const tasks = new Map(moving.map((task) => [task.id, task]));
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const run of services.sail.status().active) {
      const mine = run.taskId ? rows.taskIds.has(run.taskId) : projectId !== null && run.projectId === projectId;
      if (!mine) continue;
      const task = run.taskId ? tasks.get(run.taskId) : undefined;
      const where = run.machine ? `on ${run.machine.name}` : "on this server";
      lines.push(
        `${task ? `${taskLabel(task)} ${task.title}` : "Work without a task"}: Sail's ${run.automation}, ${where}`,
      );
      if (run.taskId) seen.add(run.taskId);
    }
    for (const task of tasks.values()) {
      if (seen.has(task.id)) continue;
      for (const link of linkedAgents(task, now)) {
        const what = link.kind === "t3_thread" ? "a T3 Code thread" : "an agent session";
        const machine = link.ref.machine?.name;
        lines.push(`${taskLabel(task)} ${task.title}: ${what}${machine ? ` on ${machine}` : ""}`);
      }
    }
    return lines;
  };

  /** The moving tasks machines hold: those whose machine can't be reached stand in the way. */
  const held = (
    ctx: BoardContext,
    rows: MovingRows,
  ): { all: string[]; away: string[]; byMachine: Map<string, string[]> } => {
    const machines = new Map(ctx.integrations.fleet.list().machines.map((m) => [m.id, m]));
    const byId = new Map(rows.rows.tasks.map((t) => [String(t.id), t]));
    const all: string[] = [];
    const away: string[] = [];
    const byMachine = new Map<string, string[]>();
    for (const id of rows.taskIds) {
      const hold = ctx.services.holds.get(id);
      if (!hold) continue;
      const machine = machines.get(hold.machineId);
      const line = `${named(byId.get(id)!)}: held by ${machine?.name ?? "a machine that was removed"}`;
      all.push(line);
      if (machine?.connection !== "connected") away.push(line);
      byMachine.set(hold.machineId, [...(byMachine.get(hold.machineId) ?? []), id]);
    }
    return { all, away, byMachine };
  };

  /**
   * The losses still untold, one line each, named from the rows read (a task in the trash too) and the machine as the
   * board has it.
   */
  const untoldItems = (
    ctx: BoardContext,
    rows: MovingRows,
    pairs: ReadonlyArray<{ taskId: string; machineId: string }>,
  ): string[] => {
    const byId = new Map(rows.rows.tasks.map((t) => [String(t.id), t]));
    return pairs.map(({ taskId, machineId }) => {
      const task = byId.get(taskId);
      let machine: string;
      try {
        machine = ctx.services.fleet.get(machineId).name;
      } catch {
        machine = "a machine that was removed";
      }
      return `${task ? named(task) : taskId}: ${machine}`;
    });
  };
  const untold = (message: string, items: string[]) =>
    new AppError("CONFLICT", refusalText([{ kind: "held", message, items }]), {
      refusals: [{ kind: "held", message, items }],
    });

  /** Why the project, or the tasks, can't leave the board now, whatever board they go to. */
  const ownRefusals = (ctx: BoardContext, rows: MovingRows): ProjectMoveRefusal[] => {
    const refusals: ProjectMoveRefusal[] = [];
    const { some, tasks, it } = words(rows);
    if (rows.whole && generalOf(ctx.db) === String(rows.projects[0]!.id)) {
      refusals.push({
        kind: "general",
        message: "General can't move: every board has its own. Move its tasks by themselves instead.",
        items: [],
      });
    }
    if (!rows.whole) {
      const epics = rows.rows.tasks.filter((t) => t.kind === "epic");
      if (epics.length > 0) {
        refusals.push({
          kind: "epic",
          message: "An epic moves only with its whole project. Move its tasks without it.",
          items: epics.map(named),
        });
      }
      const away = rows.rows.tasks.filter(
        (t) => t.kind !== "epic" && (t.archived_at !== null || t.deleted_at !== null),
      );
      if (away.length > 0) {
        refusals.push({
          kind: "put-away",
          message: "Archived tasks and tasks in the trash don't move by themselves. Bring them back first.",
          items: away.map((t) => `${named(t)}: ${t.deleted_at !== null ? "in the trash" : "archived"}`),
        });
      }
    }
    const atWork = running(ctx, rows);
    if (atWork.length > 0) {
      refusals.push({
        kind: "running",
        message: `Agents are at work on ${tasks}. Stop them, or wait for them to finish, then move ${it}.`,
        items: atWork,
      });
    }
    const { away } = held(ctx, rows);
    if (away.length > 0) {
      refusals.push({
        kind: "held",
        message: `Machines that can't be reached now hold ${some}. Move ${it} once they're connected, or remove a machine that is gone for good under Settings → Cortex, which takes its tasks back.`,
        items: away,
      });
    }
    // A machine still to be told it lost one of them is told from here before the move: one away can't be.
    const connected = new Set(
      ctx.integrations.fleet
        .list()
        .machines.filter((m) => m.connection === "connected")
        .map((m) => m.id),
    );
    const awayLosses = rows.rows.lost_holds
      .filter((h) => !connected.has(String(h.machine_id)))
      .map((h) => ({ taskId: String(h.task_id), machineId: String(h.machine_id) }));
    if (awayLosses.length > 0) {
      refusals.push({ kind: "held", message: untoldAway(rows), items: untoldItems(ctx, rows, awayLosses) });
    }
    const locks = rows.whole
      ? [ctx.services.projects.lockedForMove(String(rows.projects[0]!.id))]
      : [...rows.taskIds].map((id) => ctx.services.projects.taskLockedForMove(id));
    for (const why of new Set(locks)) if (why) refusals.push({ kind: "moving", message: why, items: [] });
    return refusals;
  };

  /** A project there that a stopped move keeps read-only takes nothing in: what came would never leave with it. */
  const movingTargets = (to: BoardContext, into: Iterable<string>, toName: string): ProjectMoveRefusal[] =>
    [...new Set(into)].flatMap((id) =>
      !to.services.projects.movingAway(id)
        ? []
        : [
            {
              kind: "moving" as const,
              message: `The project on "${toName}" is being moved to another board itself, so nothing can be put into it until that ends:`,
              items: [to.services.projects.get(id).title],
            },
          ],
    );

  /** A board as a new one starts, with nothing on it. */
  const scratchBoard = (): Db => openDatabase(":memory:");

  /**
   * The database a preview plans against: the other board's, or an empty board's for a new one, or for one that can't
   * take them, which `refusals` then says. `close` ends it.
   */
  const previewTarget = (
    fromBoard: string,
    board: string | null,
    rows: MovingRows,
  ): {
    db: Db;
    ctx: BoardContext | null;
    to: { id: string; name: string } | null;
    refusals: ProjectMoveRefusal[];
    close: () => void;
  } => {
    const refusals: ProjectMoveRefusal[] = [];
    if (board === fromBoard) refusals.push({ kind: "same-board", message: onThisBoard(rows), items: [] });
    else if (board !== null) {
      try {
        const there = openBoard(board, "to");
        return { db: there.ctx.db, ctx: there.ctx, to: { id: board, name: there.name }, refusals, close: () => {} };
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        refusals.push({ kind: "board", message: error.message, items: [] });
      }
    }
    const db = scratchBoard();
    return { db, ctx: null, to: null, refusals, close: () => db.close() };
  };
  const onThisBoard = ({ whole, taskIds }: Pick<MovingRows, "whole" | "taskIds">) =>
    whole
      ? "The project is on this board already."
      : `The ${taskIds.size === 1 ? "task is" : "tasks are"} on this board already.`;
  const missingImages = (board: string, rows: MovingRows): number => {
    const dir = host.moving.attachmentsDirOf(board);
    return rows.rows.task_attachments.filter((row) => !existsSync(imagePath(dir, row) ?? "")).length;
  };

  const preview: ProjectMoves["preview"] = (fromBoard, input) => {
    const from = openBoard(fromBoard, "from");
    const rows = collectProject(from.ctx.db, input.projectId);
    const refusals = ownRefusals(from.ctx, rows);
    const { db: target, ctx, to, close, ...there } = previewTarget(fromBoard, input.board, rows);
    refusals.push(...there.refusals);
    try {
      const at = new Date().toISOString();
      const plan = planMove(from.ctx.db, target, rows, { into: input.into, fromBoard: from.name, at });
      refusals.push(...planRefusals(plan, to?.name ?? "the new board", rows));
      if (ctx && to) refusals.push(...movingTargets(ctx, plan.targets.values(), to.name));
      const tasks = rows.rows.tasks;
      return {
        project: { id: String(rows.projects[0]!.id), title: rows.title },
        from: { id: fromBoard, name: from.name },
        to,
        refusals,
        counts: {
          tasks: tasks.length,
          epics: tasks.filter((t) => t.kind === "epic").length,
          archived: tasks.filter((t) => t.archived_at !== null && t.deleted_at === null).length,
          deleted: tasks.filter((t) => t.deleted_at !== null).length,
          images: rows.rows.task_attachments.length,
          recurring: rows.rows.sail_recurring.length,
        },
        missingImages: missingImages(fromBoard, rows),
        lostLinks: lostLinks(from.ctx.db, rows),
        sailFlagsOff: flagsOff(from.ctx.db, rows).map((t) => t.label),
        renumbered: renumberedBy(rows, plan),
        existing: plan.existing,
        copied: {
          labels: plan.labelColors.map((r) => String(r.label)),
        },
        switchedOff: {
          recurring: rows.rows.sail_recurring.filter((r) => r.enabled === 1).length,
          switches: switchesTurned(rows, input.into),
        },
        takenBack: held(from.ctx, rows).all,
      };
    } finally {
      close();
    }
  };

  /** The tasks an input names, by id; NOT_FOUND, saying where it went, for one that isn't there. */
  const pickedTasks = (ctx: BoardContext, ids: readonly string[]): MovingRows => {
    const rows = collectTasks(ctx.db, ids);
    for (const id of ids) if (!rows.taskIds.has(id)) ctx.services.tasks.resolveId(id);
    if (rows.taskIds.size < new Set(ids).size) throw new AppError("VALIDATION", "Name the tasks by their ids");
    return rows;
  };
  const chosenTargets = (targets: readonly TaskTarget[]) =>
    new Map(targets.flatMap(({ project, into }) => (into ? [[String(project.id), into.id] as const] : [])));
  /**
   * Which project each task leaves, which it goes into and the target branch it loses there, as one text to compare: all of
   * it is worked out again as the move runs, and another tab may have changed a project's repository, or a task's project or
   * branch, since the owner confirmed. A machine that is cleared isn't in it: taking a held task back sets its machine.
   */
  const assignedTo = (rows: MovingRows, plan: Pick<MovePlan, "targets" | "branchesCleared">): string => {
    const each = rows.rows.tasks.map(({ id, project_id, target_branch }) => [
      id,
      project_id,
      plan.targets.get(String(project_id)) ?? null,
      plan.branchesCleared.has(String(id)) ? target_branch : null,
    ]);
    return createHash("sha256")
      .update(JSON.stringify(each.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))))
      .digest("hex");
  };
  /** Whether the owner's choice of machine for a task can stay in a project of that board. */
  const mayRunOnThere =
    (ctx: BoardContext): NonNullable<PlanOptions["mayRunOn"]> =>
    (projectId, runOn) => {
      try {
        ctx.services.projects.machineChoice(projectId, runOn);
        return true;
      } catch (error) {
        if (error instanceof AppError) return false;
        throw error;
      }
    };
  /** Why the board has nowhere to put the tasks: no project in use at all, or not the one the owner chose (any more). */
  const goneTargets = (
    to: Db,
    targets: readonly TaskTarget[],
    chosen: TaskMoveInput["into"],
    toName: string,
  ): ProjectMoveRefusal[] => {
    if (openProjects(to).length === 0) {
      return [
        {
          kind: "into",
          message: `"${toName}" has no project in use to put the tasks in. Make one there or bring one back from its archive, or choose another board.`,
          items: [],
        },
      ];
    }
    const gone = targets.filter((t) => t.into === null && chosen[String(t.project.id)] !== undefined);
    return gone.length === 0
      ? []
      : [
          {
            kind: "into",
            message: `The project chosen on "${toName}" is archived or gone. Choose another one for the tasks of:`,
            items: gone.map((t) => String(t.project.title)),
          },
        ];
  };

  const previewTasks: ProjectMoves["previewTasks"] = (fromBoard, input) => {
    const from = openBoard(fromBoard, "from");
    const rows = pickedTasks(from.ctx, input.taskIds);
    const refusals = ownRefusals(from.ctx, rows);
    const { db: target, ctx, to, close, ...there } = previewTarget(fromBoard, input.board, rows);
    refusals.push(...there.refusals);
    try {
      const targets = ctx ? taskTargets(from.ctx.db, target, rows, input.into) : [];
      const plan = planMove(from.ctx.db, target, rows, {
        targets: chosenTargets(targets),
        ...(ctx ? { mayRunOn: mayRunOnThere(ctx) } : {}),
        fromBoard: from.name,
        at: new Date().toISOString(),
      });
      if (ctx && to) {
        refusals.push(
          ...planRefusals(plan, to.name, rows),
          ...goneTargets(ctx.db, targets, input.into, to.name),
          ...movingTargets(ctx, plan.targets.values(), to.name),
        );
      }
      const tasks = rows.rows.tasks;
      return {
        from: { id: fromBoard, name: from.name },
        to,
        tasks: tasks.map(named),
        refusals,
        projects: rows.projects.map((project) => {
          const found = targets.find((t) => t.project.id === project.id);
          return {
            id: String(project.id),
            title: String(project.title),
            tasks: tasks.filter((t) => t.project_id === project.id).length,
            into: found?.into ?? null,
            match: found?.match ?? null,
          };
        }),
        targets: ctx ? openProjects(target) : [],
        assigned: assignedTo(rows, plan),
        images: rows.rows.task_attachments.length,
        missingImages: missingImages(fromBoard, rows),
        lostLinks: lostLinks(from.ctx.db, rows),
        sailOff: flaggedTasks(rows).map(named),
        sailFlagsOff: flagsOff(from.ctx.db, rows)
          .filter((t) => !rows.taskIds.has(t.id))
          .map((t) => t.label),
        branchesCleared: tasks
          .filter((t) => plan.branchesCleared.has(String(t.id)))
          .map((t) => ({ task: named(t), branch: String(t.target_branch) })),
        machinesCleared: tasks.filter((t) => plan.machinesCleared.has(String(t.id))).map(named),
        renumbered: ctx ? renumberedBy(rows, plan) : [],
        takenBack: held(from.ctx, rows).all,
      };
    } finally {
      close();
    }
  };

  const sidesOf = (
    moveId: string,
    at: string,
    from: { id: string; name: string },
    to: { id: string; name: string },
  ): MoveSides => ({
    moveId,
    at,
    actor: ACTOR,
    from,
    to,
  });

  /** The task's images, copied to the other board's folder. Counts the rows whose file isn't there to copy. */
  const copyImagesSync = (rows: MovingRows, fromDir: string, toDir: string): { copied: number; missing: number } => {
    let copied = 0;
    let missing = 0;
    for (const row of rows.rows.task_attachments) {
      const from = imagePath(fromDir, row);
      const to = imagePath(toDir, row);
      if (!from || !to || !existsSync(from)) {
        missing += 1;
        continue;
      }
      if (!existsSync(to) || statSync(to).size !== statSync(from).size) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
      if (statSync(to).size !== statSync(from).size)
        throw new AppError("INTERNAL", `An image didn't copy whole: ${to}`);
      copied += 1;
    }
    return { copied, missing };
  };

  /** Removes the images of tasks the board doesn't have: a move that didn't happen there, or did from here. */
  const dropImages = (db: Db, dir: string, taskIds: Iterable<string>) => {
    for (const id of taskIds) {
      if (!isAttachmentPathId(id) || db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(id)) continue;
      rmSync(join(dir, id), { recursive: true, force: true });
    }
  };

  /** The Sail flags a move turns off: those that lose a blocker, and every one of a task that moves alone. */
  const flagsTurnedOff = (db: Db, rows: MovingRows): Set<string> =>
    new Set([
      ...flagsOff(db, rows).map((t) => t.id),
      ...(rows.whole ? [] : flaggedTasks(rows).map((t) => String(t.id))),
    ]);
  /** Keeps what moves from changing on the board it leaves while the move `moveId` runs; null lets it go. */
  const lock = (
    ctx: BoardContext,
    moveId: string,
    { whole, projects, taskIds }: Pick<MovingRows, "whole" | "projects" | "taskIds">,
    why: string | null,
  ) => {
    if (whole) ctx.services.projects.lockForMove(String(projects[0]!.id), why);
    else ctx.services.projects.lockTasksForMove(moveId, taskIds, why);
  };
  /** Lets it go again: in the board as it was, and as it is now, should it have been opened again meanwhile. */
  const unlock = (board: string, ctx: BoardContext, moveId: string, rows: MovingRows) => {
    for (const each of new Set([ctx, host.moving.contextOf(board) ?? ctx])) lock(each, moveId, rows, null);
  };
  /**
   * The epics the tasks were in follow the tasks they have left. Not in the transaction that took the tasks off: a
   * service's write tells the open pages as it ends. A start after a crash looks at every epic (`epics` unset).
   */
  const epicsFollow = (ctx: BoardContext, name: string, epics?: readonly string[]) => {
    if (epics?.length === 0) return;
    try {
      ctx.services.tasks.syncEpics(ACTOR, epics);
    } catch (error) {
      log.warn(`[project moves] couldn't bring ${name}'s epics up to date: ${messageOf(error)}`);
    }
  };

  /** Moves a project or tasks, from the journal's first word to its last; throws with nothing changed when it can't. */
  const carryOut = async (
    fromBoard: string,
    move: Move,
    actor: string,
  ): Promise<{
    moveId: string;
    from: BoardContext;
    to: BoardContext;
    board: ProjectMoveResult["board"];
    rows: MovingRows;
    plan: MovePlan;
    images: ProjectMoveResult["images"];
  }> => {
    // Its boards are about to go read-only, or are: a move under way would be stopped half done (ADR 0043).
    if (host.serverMoves?.leaving()) {
      throw new AppError("CONFLICT", "The server is moving to another host. Try again once it runs there.");
    }
    const from = openBoard(fromBoard, "from");
    const rows0 = move.collect(from.ctx.db);
    const own = ownRefusals(from.ctx, rows0);
    if (own.length > 0) throw new AppError("CONFLICT", refusalText(own), { refusals: own });

    let toId: string;
    /** A board made for this move, which goes again if the move doesn't happen. */
    let made: { id: string; name: string } | null = null;
    if ("board" in move.to) {
      if (move.to.board === fromBoard) throw new AppError("CONFLICT", onThisBoard(rows0));
      toId = move.to.board;
      openBoard(toId, "to");
    } else {
      made = await host.create(move.to.newBoard);
      toId = made.id;
    }
    const to = openBoard(toId, "to");
    const fromDir = host.moving.attachmentsDirOf(fromBoard);
    const toDir = host.moving.attachmentsDirOf(toId);
    /** Deletes the board made for the move, while nothing is on it; the error to throw either way. */
    const dropMade = async (error: unknown): Promise<unknown> => {
      if (!made) return error;
      try {
        const left = to.ctx.db.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number };
        if (left.n === 0) {
          await host.archive(made.id);
          await host.delete(made.id, made.name);
        }
      } catch (cleanup) {
        log.warn(`[project moves] couldn't delete the board ${made.name} made for the move: ${messageOf(cleanup)}`);
      }
      return error;
    };
    /** The plan for what moves as read now; throws what stands in its way. */
    const planFor = (rows: MovingRows, at: string): MovePlan => {
      const { options, refusals } = move.options(from.ctx, to.ctx, rows, to.name);
      const plan = planMove(from.ctx.db, to.ctx.db, rows, { ...options, fromBoard: from.name, at });
      refusals.unshift(...planRefusals(plan, to.name, rows));
      refusals.push(...movingTargets(to.ctx, plan.targets.values(), to.name));
      if (refusals.length === 0) refusals.push(...(move.confirmed?.(rows, plan, to.name) ?? []));
      if (refusals.length > 0) throw new AppError("CONFLICT", refusalText(refusals), { refusals });
      return plan;
    };
    let plan0: MovePlan;
    try {
      plan0 = planFor(rows0, "");
    } catch (error) {
      throw await dropMade(error);
    }

    const moveId = randomUUID();
    const started = new Date().toISOString();
    host.store.write(() =>
      host.store.projectMoves.add({
        id: moveId,
        projectId: String(rows0.projects[0]!.id),
        projectTitle: rows0.title,
        fromBoard,
        toBoard: toId,
        intoProjectId: plan0.into,
        taskIds: rows0.whole ? null : [...rows0.taskIds],
        createdAt: started,
      }),
    );
    crashAt("started");
    /** Back as it was on both boards; what to throw, saying why. */
    const undo = (error: unknown): unknown => {
      unlock(fromBoard, from.ctx, moveId, rows0);
      placeOn(from.ctx, from.name);
      dropImages(to.ctx.db, toDir, rows0.taskIds);
      host.store.write(() =>
        host.store.projectMoves.settle(moveId, "undone", messageOf(error), new Date().toISOString()),
      );
      return error instanceof AppError
        ? error
        : new AppError("INTERNAL", `The move stopped, and everything stays where it was: ${messageOf(error)}`);
    };

    try {
      // A machine still to be told it lost one of the tasks is told from here, through this board's store there, which
      // has the work, the sessions and the fence: the other board's store never had them (ADR 0038). First what is owed
      // already, so a move that can't happen takes nothing from a machine that holds a task now.
      const ids = [...rows0.taskIds];
      const owed = await from.ctx.integrations.fleetSync.settleLosses(ids, settleWithin);
      if (owed.length > 0) throw untold(untoldSlow(rows0), untoldItems(from.ctx, rows0, owed));
      // A machine's copy is the task until it is given back: take each back, then nothing goes out again meanwhile.
      for (const [, taken] of held(from.ctx, rows0).byMachine) {
        for (const id of taken) await from.ctx.integrations.fleetSync.release(id, {}, actor);
      }
      const left = await from.ctx.integrations.fleetSync.settleLosses(ids, settleWithin);
      if (left.length > 0) throw untold(untoldAfter(rows0), untoldItems(from.ctx, rows0, left));
      const ids0 = rows0.whole ? null : ids;
      lock(
        from.ctx,
        moveId,
        rows0,
        `${movingIs(rows0.title, ids0)} being moved to "${to.name}", so ${words(rows0).it === "it" ? "it" : "they"} can't be changed until the move ends.`,
      );
      // The bulk of the images before the rest, without holding up the server; the rest copies with the rows.
      for (const id of rows0.taskIds) {
        if (!isAttachmentPathId(id) || !existsSync(join(fromDir, id))) continue;
        await cp(join(fromDir, id), join(toDir, id), { recursive: true, force: true });
      }
      crashAt("images");
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      throw await dropMade(undo(error));
    }

    // From here to the end nothing waits, so nothing else on the server writes in between.
    const at = new Date().toISOString();
    const sides = sidesOf(moveId, at, { id: fromBoard, name: from.name }, { id: toId, name: to.name });
    let rows: MovingRows;
    let plan: MovePlan;
    let images: { copied: number; missing: number };
    try {
      rows = move.collect(from.ctx.db);
      // Again as it goes: something may have started since the owner looked.
      const now = ownRefusals(from.ctx, rows).filter((r) => r.kind !== "moving");
      const holding = held(from.ctx, rows).all;
      if (holding.length > 0)
        now.push({ kind: "held", message: `Machines took ${words(rows).some} meanwhile.`, items: holding });
      const untoldNow = rows.rows.lost_holds.map((h) => ({
        taskId: String(h.task_id),
        machineId: String(h.machine_id),
      }));
      if (untoldNow.length > 0) {
        now.push({ kind: "held", message: untoldAfter(rows), items: untoldItems(from.ctx, rows, untoldNow) });
      }
      if (now.length > 0) throw new AppError("CONFLICT", refusalText(now), { refusals: now });
      plan = planFor(rows, at);
      images = copyImagesSync(rows, fromDir, toDir);
      const off = flagsTurnedOff(from.ctx.db, rows);
      const numberOf = otherTasks(from.ctx.db, rows);
      transaction(to.ctx.db, () => loadInto(to.ctx.db, rows, plan, sides, { flagsOff: off, numberOf }));
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      throw await dropMade(undo(error));
    }
    crashAt("loaded");
    // Before it is taken off the old board, which may fail and leave it here all the same.
    placeOn(to.ctx, to.name);

    try {
      const off = flagsTurnedOff(from.ctx.db, rows);
      transaction(from.ctx.db, () => removeFrom(from.ctx.db, rows, plan, sides, { flagsOff: off }));
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      // It is whole on the other board: it stays locked here until a start finishes the move, rather than be on both.
      log.warn(
        `[project moves] ${rows.title} is on ${to.name} but couldn't be removed from ${from.name}: ${messageOf(error)}`,
      );
      throw new AppError(
        "INTERNAL",
        `${movingIs(rows.title, rows.whole ? null : [...rows.taskIds])} on "${to.name}" now, but couldn't be taken off this ` +
          `board: ${messageOf(error)}. What is left here stays read-only and is taken off when the server starts again.`,
      );
    }
    crashAt("removed");
    const epics = rows.crossLinks.flatMap((l) => (l.kind === "epic" ? [l.otherId] : []));
    epicsFollow(from.ctx, from.name, [...new Set(epics)]);
    settleDone(moveId, fromBoard, rows.taskIds);
    unlock(fromBoard, from.ctx, moveId, rows);
    // A machine that joined meanwhile passed the projects of the tasks by.
    if (!rows.whole) placeOn(from.ctx, from.name);
    from.ctx.bus.publish({ type: "board.reset" });
    to.ctx.bus.publish({ type: "board.reset" });
    logInfo(log, "boards", `moved ${rows.whole ? "the project " : ""}${rows.title} from ${from.name} to ${to.name}`);
    return {
      moveId,
      from: from.ctx,
      to: to.ctx,
      board: { id: toId, name: to.name, path: `${host.scope(toId).pagePath()}/` },
      rows,
      plan,
      images,
    };
  };

  const finishMove = async (fromBoard: string, input: ProjectMoveInput, actor: string): Promise<ProjectMoveResult> => {
    const { moveId, from, to, board, rows, plan, images } = await carryOut(
      fromBoard,
      {
        collect: (db) => {
          const moved = movedProject(db, input.projectId);
          if (moved) throw new AppError("CONFLICT", moved);
          return collectProject(db, input.projectId);
        },
        options: () => ({ options: { into: input.into }, refusals: [] }),
        to: input.to,
      },
      actor,
    );
    const projectId = String(rows.projects[0]!.id);
    const targetProject = plan.into ?? projectId;
    return {
      moveId,
      board,
      projectId: targetProject,
      tasks: rows.taskIds.size,
      renumbered: renumberedBy(rows, plan).length,
      images,
      folders: await carryFolders(from, to, projectId, targetProject),
    };
  };

  /** Their projects stay, so nothing is done to the projects' folders on machines. */
  const finishTasks = async (fromBoard: string, input: TaskMoveRequest, actor: string): Promise<TaskMoveResult> => {
    const { moveId, board, rows, plan, images } = await carryOut(
      fromBoard,
      {
        collect: () => pickedTasks(openBoard(fromBoard, "from").ctx, input.taskIds),
        options: (from, to, picked, toName) => {
          const targets = taskTargets(from.db, to.db, picked, input.into);
          const refusals = goneTargets(to.db, targets, input.into, toName);
          const unsure = targets.filter((t) => t.into === null && input.into[String(t.project.id)] === undefined);
          if (refusals.length === 0 && unsure.length > 0) {
            refusals.push({
              kind: "into",
              message: `"${toName}" has no project that is the same. Choose one there for the tasks of:`,
              items: unsure.map((t) => String(t.project.title)),
            });
          }
          return { options: { targets: chosenTargets(targets), mayRunOn: mayRunOnThere(to) }, refusals };
        },
        confirmed: (picked, planned, toName) =>
          assignedTo(picked, planned) === input.assigned
            ? []
            : [
                {
                  kind: "into",
                  message: `Where a task goes on "${toName}", or the target branch it loses there, has changed since you looked. Check it again, then move.`,
                  items: [],
                },
              ],
        to: { board: input.board },
      },
      actor,
    );
    return {
      moveId,
      board,
      tasks: rows.rows.tasks.map((task) => {
        const choice = plan.numbers.get(String(task.id))!;
        return {
          taskId: String(task.id),
          title: String(task.title),
          from: taskLabel({ number: Number(task.number), numberPrefix: String(task.number_prefix) }),
          to: taskLabel({ number: choice.number, numberPrefix: choice.prefix }),
        };
      }),
      images,
    };
  };

  /**
   * A machine that joined or left while the project was locked passed it by (`followOnlyMachine`): the board that has it
   * now places it. It never decides how the move went.
   */
  const placeOn = (board: BoardContext, name: string) => {
    try {
      board.services.projects.followOnlyMachine();
    } catch (error) {
      log.warn(`[project moves] couldn't put ${name}'s projects on its only machine: ${messageOf(error)}`);
    }
  };

  /** The move is done on both boards: the old board's images go, and the journal is closed. */
  const settleDone = (moveId: string, fromBoard: string, taskIds: Iterable<string>) => {
    const ctx = host.moving.contextOf(fromBoard);
    if (ctx) dropImages(ctx.db, host.moving.attachmentsDirOf(fromBoard), taskIds);
    host.store.write(() => host.store.projectMoves.settle(moveId, "done", null, new Date().toISOString()));
  };

  /**
   * The project's folder on each machine that had one set up for it, set up for the board it moved to, then forgotten
   * for the board it left, whose store there would otherwise still claim the folder (an agent's call that names only
   * the folder would be refused as being for two boards). Machines that can't be reached keep it for the old board
   * only: the folder is chosen again there, in the project's settings.
   */
  const carryFolders = async (
    from: BoardContext,
    to: BoardContext,
    projectId: string,
    targetProject: string,
  ): Promise<ProjectMoveResult["folders"]> => {
    const results: ProjectMoveResult["folders"] = [];
    // Each machine's report as it stands now, before anything is awaited: the old board's reconciler forgets the
    // project on machines in the background (machineProjects), and a report it refreshed would no longer list it.
    const had = from.integrations.fleet.list().machines.flatMap((machine) => {
      const checkout = from.integrations.fleet.checkouts(machine.id)?.find((c) => c.projectId === projectId);
      return checkout ? [{ machine, checkout }] : [];
    });
    for (const { machine, checkout } of had) {
      const path = checkout.state === "ready" ? checkout.path : null;
      let carried: string | null = null;
      const there = to.integrations.fleet.checkouts(machine.id)?.find((c) => c.projectId === targetProject);
      if (path && there?.state !== "ready") {
        try {
          await to.integrations.machineProjects.set(machine.id, targetProject, path);
        } catch (error) {
          carried = `${messageOf(error)} Choose its folder there again, under Settings › Projects.`;
        }
      }
      // Forgotten either way: the project is gone from the old board, and the folder must not stay that board's there.
      const forgot = await from.integrations.machineProjects.forget(machine.id, projectId);
      if (!path) {
        if (forgot) log.warn(`[project moves] ${forgot}`);
        continue;
      }
      const note = [carried, forgot].filter((n) => n !== null).join(" ");
      results.push({ machine: machine.name, done: carried === null, note: note || null });
    }
    return results;
  };

  /**
   * The number each task of a stopped move got on the board it went to. A task that has moved on from there since arrived
   * as well, and its pointer has the number; one that is nowhere was deleted there and has none.
   */
  const numbersThere = (
    move: { fromBoard: string; toBoard: string },
    to: Db,
    taskIds: readonly string[],
  ): Map<string, NumberChoice> => {
    const numbers = new Map<string, NumberChoice>(
      (
        to.prepare(`SELECT id, number, number_prefix FROM tasks WHERE id ${IN}`).all(JSON.stringify(taskIds)) as Row[]
      ).map((t) => [
        String(t.id),
        { prefix: String(t.number_prefix), number: Number(t.number), movedFrom: null, back: false },
      ]),
    );
    // Every other board is looked at, but not the one it leaves, whose copy is what this move is about.
    const others = host.all().filter((b) => b.id !== move.fromBoard && b.id !== move.toBoard);
    for (const id of taskIds) {
      const wentOn = numbers.has(id) ? null : pointerOf(to, id);
      if (!wentOn) continue;
      const dbs = others.map((b) => host.moving.contextOf(b.id)?.db);
      if (dbs.some((db) => db?.prepare("SELECT 1 FROM tasks WHERE id = ?").get(id) !== undefined)) {
        numbers.set(id, { prefix: wentOn.numberPrefix, number: wentOn.number, movedFrom: null, back: false });
      } else if (dbs.includes(undefined)) {
        throw new AppError("CONFLICT", "a board some of its tasks may have moved on to isn't open");
      }
    }
    return numbers;
  };

  /** Whether the whole project of a stopped move has moved on from the board it went to since. */
  const projectWentOn = (to: Db, { id, projectId }: { id: string; projectId: string }): boolean =>
    to
      .prepare(
        `SELECT 1 FROM project_moves WHERE side = 'out' AND project_id = ? AND task_ids_json IS NULL
           AND at >= (SELECT at FROM project_moves WHERE id = ? AND side = 'in')`,
      )
      .get(projectId, id) !== undefined;

  /**
   * While a move stays open, what is left of it where it was is kept as it is: the lock lives in memory, and a task
   * changed or added there would be removed with the rest, or never reach the other board. The owner ends it either way:
   * by opening both boards again, or by deleting the copy on the other board to keep this one.
   */
  const hold = (move: ProjectMoveRecord) => {
    const from = host.moving.contextOf(move.fromBoard);
    const toName = recordOf(move.toBoard)?.name ?? move.toBoard;
    // Tasks put into a project the other board had keep it company there: only they are deleted to keep this copy.
    const intoTitle = (() => {
      if (move.intoProjectId === null) return null;
      const row = host.moving
        .contextOf(move.toBoard)
        ?.db.prepare("SELECT title FROM projects WHERE id = ?")
        .get(move.intoProjectId) as { title: string } | undefined;
      return row?.title ?? "the project they went into";
    })();
    const picked = move.taskIds;
    const keepHere = picked
      ? `delete ${picked.length === 1 ? "the task" : "the tasks"} for good (trash, then empty it) on "${toName}", or that board,`
      : intoTitle === null
        ? `delete the project on "${toName}", or that board,`
        : `delete for good (trash, then empty it) the tasks that came into "${intoTitle}" on "${toName}", or that board,`;
    const them = picked && picked.length !== 1 ? "them" : "it";
    const why =
      `${movingIs(move.projectTitle, picked)} being moved to "${toName}", so ${them === "it" ? "it" : "they"} can't be ` +
      `changed until the move ends. The server finishes it when it next starts with both boards open. To keep ${them} ` +
      `here instead, ${keepHere} and start the server again.`;
    if (picked) from?.services.projects.lockTasksForMove(move.id, picked, why);
    else from?.services.projects.lockForMove(move.projectId, why);
  };
  const holdUnfinished: ProjectMoves["holdUnfinished"] = (board) => {
    for (const move of host.store.projectMoves.open()) if (move.fromBoard === board) hold(move);
  };

  const recover = () => {
    for (const move of host.store.projectMoves.open()) {
      const from = host.moving.contextOf(move.fromBoard);
      const to = host.moving.contextOf(move.toBoard);
      const side = (db: Db, which: "in" | "out") =>
        db.prepare("SELECT 1 FROM project_moves WHERE id = ? AND side = ?").get(move.id, which) !== undefined;
      const now = new Date().toISOString();
      const toName = recordOf(move.toBoard)?.name ?? move.toBoard;
      const picked = move.taskIds;
      /** The tasks of the move that a board has: those the journal names, or the project's. */
      const tasksOn = (db: Db, projectId: string): string[] =>
        (picked
          ? (db.prepare(`SELECT id FROM tasks WHERE id ${IN}`).all(JSON.stringify(picked)) as Row[])
          : (db.prepare("SELECT id FROM tasks WHERE project_id = ?").all(projectId) as Row[])
        ).map((r) => String(r.id));
      // A board of the move was deleted: the project stays on the one that has it, and nothing is left to finish.
      if (!recordOf(move.toBoard) || !recordOf(move.fromBoard)) {
        const done = recordOf(move.toBoard) ? !!to && side(to.db, "in") : !!from && side(from.db, "out");
        host.store.write(() =>
          host.store.projectMoves.settle(move.id, done ? "done" : "undone", "A board of the move was deleted", now),
        );
        logInfo(log, "boards", `settled the move of ${move.projectTitle}, one of whose boards was deleted`);
        continue;
      }
      if (!from || !to) {
        log.warn(`[project moves] the move of ${move.projectTitle} waits for both boards to open`);
        hold(move);
        continue;
      }
      try {
        const left = side(from.db, "out");
        // The owner deleted its copy where it went, to keep it here: as if it had never arrived. Put into a project of
        // the other board's, that copy is its tasks there, not the project, which has tasks of its own.
        const moved = tasksOn(from.db, move.projectId);
        const came = side(to.db, "in");
        const numbers = came && !left ? numbersThere(move, to.db, moved) : new Map<string, NumberChoice>();
        const there =
          numbers.size > 0 ||
          (!picked &&
            move.intoProjectId === null &&
            (to.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(move.projectId) !== undefined ||
              // With no tasks, only the record of its next move says that it was there and went on.
              (moved.length === 0 && projectWentOn(to.db, move))));
        const arrived = came && (left || there);
        if (!arrived) {
          // It never committed there, or its copy there was deleted: the project is whole where it was.
          dropImages(to.db, host.moving.attachmentsDirOf(move.toBoard), moved);
          host.store.write(() =>
            host.store.projectMoves.settle(move.id, "undone", "The server stopped during the move", now),
          );
          logInfo(log, "boards", `undid the move of ${move.projectTitle}, which the server stopped in`);
          continue;
        }
        if (!left) {
          const rows = picked ? collectTasks(from.db, picked) : collectProject(from.db, move.projectId);
          const received = to.db
            .prepare("SELECT tasks FROM project_moves WHERE id = ? AND side = 'in'")
            .get(move.id) as { tasks: number } | undefined;
          if (rows.taskIds.size > (received?.tasks ?? 0)) {
            throw new AppError(
              "CONFLICT",
              `"${move.projectTitle}" has tasks the other board didn't receive, so it is kept where it was, locked`,
            );
          }
          const plan = { into: move.intoProjectId, numbers };
          const fromName = recordOf(move.fromBoard)?.name ?? move.fromBoard;
          const sides = sidesOf(
            move.id,
            now,
            { id: move.fromBoard, name: fromName },
            { id: move.toBoard, name: toName },
          );
          const off = flagsTurnedOff(from.db, rows);
          transaction(from.db, () => removeFrom(from.db, rows, plan, sides, { flagsOff: off }));
          logInfo(log, "boards", `finished the move of ${move.projectTitle} to ${toName}, which the server stopped in`);
        }
        // Which epics the tasks left isn't known any more.
        if (picked) epicsFollow(from, recordOf(move.fromBoard)?.name ?? move.fromBoard);
        settleDone(
          move.id,
          move.fromBoard,
          picked ?? [...moved, ...tasksOn(to.db, move.intoProjectId ?? move.projectId)],
        );
      } catch (error) {
        log.warn(`[project moves] couldn't settle the move of ${move.projectTitle}: ${messageOf(error)}`);
        if (host.store.projectMoves.open().some((m) => m.id === move.id)) hold(move);
      }
    }
  };

  const whereIs: ProjectMoves["whereIs"] = (board, ref) => {
    let ctx = host.moving.contextOf(board);
    let pointer = ctx ? pointerOf(ctx.db, ref) : null;
    if (!pointer) return null;
    const first = pointer;
    const seen = new Set<string>([board]);
    const taskOn = (boardId: string, db: Db, taskId: string): MovedAwayNow["now"] => {
      const task = db.prepare("SELECT id, number, number_prefix FROM tasks WHERE id = ?").get(taskId) as
        | Row
        | undefined;
      return task
        ? {
            boardId,
            boardName: recordOf(boardId)?.name ?? first.board.name,
            taskId: String(task.id),
            number: Number(task.number),
            numberPrefix: String(task.number_prefix),
            path: `${host.scope(boardId).pagePath()}/?task=${String(task.id)}`,
          }
        : null;
    };
    /**
     * Where the walk broke (a board restored from before the task came, or went on, or one not there): the task may be on
     * any other board it went on to, so only a look at every board says it is on none. One that can't be read may have it.
     */
    const lookEverywhere = (taskId: string): MovedAwayNow => {
      let unreadable = false;
      // Not a board being brought in: nothing moves into one (`recordOf`), so it has no task that moved.
      for (const record of host.all()) {
        if (record.id === board) continue;
        const other = host.moving.contextOf(record.id);
        if (!other) {
          unreadable = true;
          continue;
        }
        const now = taskOn(record.id, other.db, taskId);
        if (now) return { pointer: first, now };
      }
      return { pointer: first, now: null, ...(unreadable ? { unreadable: true } : {}) };
    };
    // Each board it moved on from kept a pointer too; the board that has it ends the walk.
    for (;;) {
      const next = pointer.board.id;
      ctx = host.moving.contextOf(next);
      if (!ctx || seen.has(next)) return lookEverywhere(pointer.taskId);
      seen.add(next);
      const now = taskOn(next, ctx.db, pointer.taskId);
      if (now) return { pointer: first, now };
      const further = pointerOf(ctx.db, pointer.taskId);
      if (!further) return lookEverywhere(pointer.taskId);
      pointer = further;
    }
  };

  const movedAway: ProjectMoves["movedAway"] = (board) => {
    const ctx = host.moving.contextOf(board);
    if (!ctx) return [];
    return [...pointersById(ctx.db).values()]
      .sort((a, b) => a.numberPrefix.localeCompare(b.numberPrefix) || a.number - b.number)
      .flatMap((pointer) => {
        const found = whereIs(board, pointer.taskId);
        return found ? [found] : [];
      });
  };

  const repositoryElsewhere: ProjectMoves["repositoryElsewhere"] = (board, address) =>
    host.store.boards.all().flatMap((record) => {
      const ctx = record.id === board || record.archivedAt !== null ? null : host.moving.contextOf(record.id);
      const row = ctx?.db
        .prepare("SELECT id, title FROM projects WHERE repository = ? ORDER BY archived_at IS NOT NULL, created_at")
        .get(address) as Row | undefined;
      return row
        ? [{ board: { id: record.id, name: record.name }, project: { id: String(row.id), title: String(row.title) } }]
        : [];
    });

  /** What is owed already, told before the move takes its turn: a machine slow to answer holds up no other move. */
  const settleFirst = async (fromBoard: string, collect: Move["collect"]): Promise<void> => {
    try {
      const from = openBoard(fromBoard, "from");
      await from.ctx.integrations.fleetSync.settleLosses([...collect(from.ctx.db).taskIds], settleWithin);
    } catch {
      // The move itself says why it can't go.
    }
  };

  return {
    preview,
    movedAway,
    repositoryElsewhere,
    previewTasks,
    move: async (fromBoard, input, opts = {}) => {
      await settleFirst(fromBoard, (db) => collectProject(db, input.projectId));
      return inTurn(() => finishMove(fromBoard, input, opts.actor ?? ACTOR));
    },
    holdUnfinished,
    moveTasks: async (fromBoard, input, opts = {}) => {
      await settleFirst(fromBoard, (db) => collectTasks(db, input.taskIds));
      return inTurn(() => finishTasks(fromBoard, input, opts.actor ?? ACTOR));
    },
    recover,
    whereIs,
  };
}

/** Where a board keeps a task's image: `<dir>/<task id>/<id>.<extension>`; null for a row that names no file. */
function imagePath(dir: string, row: Row): string | null {
  const ext = attachmentExtension(String(row.mime));
  const id = row.id;
  const taskId = row.task_id;
  if (!ext || !isAttachmentPathId(id) || !isAttachmentPathId(taskId)) return null;
  return join(dir, taskId, `${id}.${ext}`);
}

/** The tasks whose number the move changes, with both. */
function renumberedBy(rows: MovingRows, plan: Pick<MovePlan, "numbers">): RenumberedTask[] {
  return rows.rows.tasks.flatMap((task) => {
    const choice = plan.numbers.get(String(task.id))!;
    if (choice.prefix === String(task.number_prefix) && choice.number === Number(task.number)) return [];
    return [
      {
        taskId: String(task.id),
        title: String(task.title),
        from: taskLabel({ number: Number(task.number), numberPrefix: String(task.number_prefix) }),
        to: taskLabel({ number: choice.number, numberPrefix: choice.prefix }),
        back: choice.back,
      },
    ];
  });
}

/** The tasks a moving task has a link with, which stay, by id. */
function otherTasks(db: Db, rows: MovingRows): (id: string) => Row | undefined {
  const ids = JSON.stringify(rows.crossLinks.map((l) => l.otherId));
  const found = new Map(
    (db.prepare(`SELECT id, number, number_prefix, title FROM tasks WHERE id ${IN}`).all(ids) as Row[]).map((t) => [
      String(t.id),
      t,
    ]),
  );
  return (id) => found.get(id);
}

/** Why a project id names nothing here because it moved away: a sentence, or null. */
function movedProject(db: Db, projectId: string): string | null {
  if (db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) return null;
  const out = db
    .prepare(
      "SELECT project_title, other_board_name, at FROM project_moves WHERE project_id = ? AND side = 'out' AND task_ids_json IS NULL ORDER BY at DESC",
    )
    .get(projectId) as Row | undefined;
  return out
    ? `"${String(out.project_title)}" moved to the board "${String(out.other_board_name)}" on ${String(out.at).slice(0, 10)}.`
    : null;
}

/** One sentence for refusals thrown as an error. */
export const refusalText = (refusals: readonly ProjectMoveRefusal[]): string =>
  refusals.map((r) => (r.items.length > 0 ? `${r.message} ${r.items.join("; ")}.` : r.message)).join(" ");
