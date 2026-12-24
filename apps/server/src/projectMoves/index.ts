import { randomUUID } from "node:crypto";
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
  type RepositoryElsewhere,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { BoardHost } from "../boards/host.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { AppError } from "../errors.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { collectProject, type ProjectRows, type Row } from "./collect.ts";
import { pointerOf, pointersById } from "./pointers.ts";
import { flagsOff, lostLinks, named, planMove, planRefusals, type MovePlan } from "./plan.ts";
import { loadInto, removeFrom, switchesTurned, type MoveSides } from "./write.ts";

// Moving a project to another board of this server (ADR 0040, docs/features/project-moves.md). The server's journal
// says which moves were started; each board's own record (`project_moves`) says how far one got, which is what a start
// after a crash goes by.

type BoardContext = AppContext & { db: Db };

/** Where a move stops in a test, as if the process died there: nothing after it runs, nothing is undone. */
export type MovePoint = "started" | "images" | "loaded" | "removed";

export class SimulatedCrash extends Error {}

export interface ProjectMoves {
  preview(fromBoard: string, input: ProjectMovePreviewInput): ProjectMovePreview;
  move(fromBoard: string, input: ProjectMoveInput, opts?: { actor?: string }): Promise<ProjectMoveResult>;
  /** At start, before the boards run: finishes or undoes each move the journal hasn't closed. */
  recover(): void;
  /**
   * Where a task that moved away from `board` with its project is now, following it when it moved on again; null when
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
const UNTOLD_AWAY =
  "Machines that lost some of its tasks haven't been told to stop them yet, and can't be reached now. Move it once they're connected, or remove a machine that is gone for good under Settings → Cortex, which forgets what it was still to be told.";
const UNTOLD_SLOW =
  "Machines that lost some of its tasks are still being told to stop them, and haven't answered yet. Try again shortly.";
const UNTOLD_AFTER =
  "Its tasks were taken back from their machines, which are still being told to stop them and haven't answered yet. Move it again once they have.";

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
          : `"${record.name}" ${state}. Restore it first, or move the project to another board.`,
      );
    }
    return { ctx, name: record.name };
  };

  const generalOf = (db: Db): string | null => {
    const row = db.prepare("SELECT value_json FROM settings WHERE key = ?").get(GENERAL_PROJECT_KEY) as
      | { value_json: string }
      | undefined;
    try {
      return row ? (JSON.parse(row.value_json) as string) : null;
    } catch {
      return null;
    }
  };

  /** Agents at work for the project's tasks, or for the project itself, with the task and where. */
  const running = (ctx: BoardContext, rows: ProjectRows): string[] => {
    const { services } = ctx;
    const projectId = String(rows.project.id);
    const now = Date.now();
    const tasks = new Map(services.tasks.summaries({ projectId }).map((task) => [task.id, task]));
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const run of services.sail.status().active) {
      const mine = run.taskId ? rows.taskIds.has(run.taskId) : run.projectId === projectId;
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

  /** The project's tasks machines hold: those whose machine can't be reached stand in the way. */
  const held = (
    ctx: BoardContext,
    rows: ProjectRows,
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
    rows: ProjectRows,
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

  /** Why the project can't leave its board now, whatever board it goes to. */
  const ownRefusals = (ctx: BoardContext, rows: ProjectRows): ProjectMoveRefusal[] => {
    const refusals: ProjectMoveRefusal[] = [];
    const projectId = String(rows.project.id);
    if (generalOf(ctx.db) === projectId) {
      refusals.push({
        kind: "general",
        message: "General can't move: every board has its own. Move its tasks to another project first.",
        items: [],
      });
    }
    const atWork = running(ctx, rows);
    if (atWork.length > 0) {
      refusals.push({
        kind: "running",
        message: "Agents are at work on its tasks. Stop them, or wait for them to finish, then move it.",
        items: atWork,
      });
    }
    const { away } = held(ctx, rows);
    if (away.length > 0) {
      refusals.push({
        kind: "held",
        message:
          "Machines that can't be reached now hold some of its tasks. Move it once they're connected, or remove a machine that is gone for good under Settings → Cortex, which takes its tasks back.",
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
      refusals.push({ kind: "held", message: UNTOLD_AWAY, items: untoldItems(ctx, rows, awayLosses) });
    }
    const why = ctx.services.projects.lockedForMove(projectId);
    if (why) refusals.push({ kind: "moving", message: why, items: [] });
    return refusals;
  };

  /** A board as a new one starts, with nothing on it. */
  const scratchBoard = (): Db => openDatabase(":memory:");

  const preview: ProjectMoves["preview"] = (fromBoard, input) => {
    const from = openBoard(fromBoard, "from");
    const rows = collectProject(from.ctx.db, input.projectId);
    const refusals = ownRefusals(from.ctx, rows);
    let to: { id: string; name: string } | null = null;
    let target: Db;
    let scratch = false;
    if (input.board === null) {
      target = scratchBoard();
      scratch = true;
    } else if (input.board === fromBoard) {
      refusals.push({ kind: "same-board", message: "The project is on this board already.", items: [] });
      target = scratchBoard();
      scratch = true;
    } else {
      try {
        const there = openBoard(input.board, "to");
        to = { id: input.board, name: there.name };
        target = there.ctx.db;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        refusals.push({ kind: "board", message: error.message, items: [] });
        target = scratchBoard();
        scratch = true;
      }
    }
    try {
      const at = new Date().toISOString();
      const plan = planMove(from.ctx.db, target, rows, { into: input.into, fromBoard: from.name, at });
      refusals.push(...planRefusals(plan, to?.name ?? "the new board"));
      const tasks = rows.rows.tasks;
      const images = rows.rows.task_attachments;
      const dir = host.moving.attachmentsDirOf(fromBoard);
      return {
        project: { id: String(rows.project.id), title: String(rows.project.title) },
        from: { id: fromBoard, name: from.name },
        to,
        refusals,
        counts: {
          tasks: tasks.length,
          epics: tasks.filter((t) => t.kind === "epic").length,
          archived: tasks.filter((t) => t.archived_at !== null && t.deleted_at === null).length,
          deleted: tasks.filter((t) => t.deleted_at !== null).length,
          images: images.length,
          recurring: rows.rows.sail_recurring.length,
        },
        missingImages: images.filter((row) => !existsSync(imagePath(dir, row) ?? "")).length,
        lostLinks: lostLinks(from.ctx.db, rows),
        sailFlagsOff: flagsOff(from.ctx.db, rows).map((t) => t.label),
        renumbered: rows.rows.tasks.flatMap((task) => {
          const choice = plan.numbers.get(String(task.id))!;
          if (choice.prefix === String(task.number_prefix) && choice.number === Number(task.number)) return [];
          return [
            {
              taskId: String(task.id),
              title: String(task.title),
              from: taskLabel({ number: Number(task.number), numberPrefix: String(task.number_prefix) }),
              to: taskLabel({ number: choice.number, numberPrefix: choice.prefix }),
            },
          ];
        }),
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
      if (scratch) target.close();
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
  const copyImagesSync = (rows: ProjectRows, fromDir: string, toDir: string): { copied: number; missing: number } => {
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

  const finishMove = async (fromBoard: string, input: ProjectMoveInput, actor: string): Promise<ProjectMoveResult> => {
    // Its boards are about to go read-only, or are: a move under way would be stopped half done (ADR 0043).
    if (host.serverMoves?.leaving()) {
      throw new AppError("CONFLICT", "The server is moving to another host. Move the project once it runs there.");
    }
    const from = openBoard(fromBoard, "from");
    const moved = movedProject(from.ctx.db, input.projectId);
    if (moved) throw new AppError("CONFLICT", moved);
    const rows0 = collectProject(from.ctx.db, input.projectId);
    const own = ownRefusals(from.ctx, rows0);
    if (own.length > 0) throw new AppError("CONFLICT", refusalText(own), { refusals: own });

    let toId: string;
    /** A board made for this move, which goes again if the move doesn't happen. */
    let made: { id: string; name: string } | null = null;
    if ("board" in input.to) {
      if (input.to.board === fromBoard) throw new AppError("CONFLICT", "The project is on this board already.");
      toId = input.to.board;
      openBoard(toId, "to");
    } else {
      made = await host.create(input.to.newBoard);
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
    {
      const plan = planMove(from.ctx.db, to.ctx.db, rows0, { into: input.into, fromBoard: from.name, at: "" });
      const refusals = planRefusals(plan, to.name);
      if (refusals.length > 0) throw await dropMade(new AppError("CONFLICT", refusalText(refusals), { refusals }));
    }

    const projectId = String(rows0.project.id);
    const moveId = randomUUID();
    const started = new Date().toISOString();
    host.store.write(() =>
      host.store.projectMoves.add({
        id: moveId,
        projectId,
        projectTitle: String(rows0.project.title),
        fromBoard,
        toBoard: toId,
        intoProjectId: input.into,
        createdAt: started,
      }),
    );
    crashAt("started");
    /** Back as it was on both boards; what to throw, saying why. */
    const undo = (error: unknown): unknown => {
      from.ctx.services.projects.lockForMove(projectId, null);
      placeOn(from.ctx, from.name);
      dropImages(to.ctx.db, toDir, rows0.taskIds);
      host.store.write(() =>
        host.store.projectMoves.settle(moveId, "undone", messageOf(error), new Date().toISOString()),
      );
      return error instanceof AppError
        ? error
        : new AppError("INTERNAL", `The move stopped, and the project stays where it was: ${messageOf(error)}`);
    };

    try {
      // A machine still to be told it lost one of its tasks is told from here, through this board's store there, which
      // has the work, the sessions and the fence: the other board's store never had them (ADR 0038). First what is owed
      // already, so a move that can't happen takes nothing from a machine that holds a task now.
      const ids = [...rows0.taskIds];
      const owed = await from.ctx.integrations.fleetSync.settleLosses(ids, settleWithin);
      if (owed.length > 0) throw untold(UNTOLD_SLOW, untoldItems(from.ctx, rows0, owed));
      // A machine's copy is the task until it is given back: take each back, then nothing goes out again meanwhile.
      for (const [, taken] of held(from.ctx, rows0).byMachine) {
        for (const id of taken) await from.ctx.integrations.fleetSync.release(id, {}, actor);
      }
      const left = await from.ctx.integrations.fleetSync.settleLosses(ids, settleWithin);
      if (left.length > 0) throw untold(UNTOLD_AFTER, untoldItems(from.ctx, rows0, left));
      from.ctx.services.projects.lockForMove(
        projectId,
        `"${String(rows0.project.title)}" is being moved to "${to.name}", so it can't be changed until the move ends.`,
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
    let rows: ProjectRows;
    let plan: MovePlan;
    let images: { copied: number; missing: number };
    try {
      rows = collectProject(from.ctx.db, projectId);
      // Again as it goes: something may have started since the owner looked.
      const now = ownRefusals(from.ctx, rows).filter((r) => r.kind !== "moving");
      const holding = held(from.ctx, rows).all;
      if (holding.length > 0)
        now.push({ kind: "held", message: "Machines took some of its tasks meanwhile.", items: holding });
      const untoldNow = rows.rows.lost_holds.map((h) => ({
        taskId: String(h.task_id),
        machineId: String(h.machine_id),
      }));
      if (untoldNow.length > 0) {
        now.push({ kind: "held", message: UNTOLD_AFTER, items: untoldItems(from.ctx, rows, untoldNow) });
      }
      if (now.length > 0) throw new AppError("CONFLICT", refusalText(now), { refusals: now });
      plan = planMove(from.ctx.db, to.ctx.db, rows, { into: input.into, fromBoard: from.name, at });
      const refusals = planRefusals(plan, to.name);
      if (refusals.length > 0) throw new AppError("CONFLICT", refusalText(refusals), { refusals });
      images = copyImagesSync(rows, fromDir, toDir);
      const off = new Set(flagsOff(from.ctx.db, rows).map((t) => t.id));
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
      const off = new Set(flagsOff(from.ctx.db, rows).map((t) => t.id));
      transaction(from.ctx.db, () => removeFrom(from.ctx.db, rows, plan, sides, { flagsOff: off }));
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      // It is whole on the other board: it stays locked here until a start finishes the move, rather than be on both.
      log.warn(
        `[project moves] ${String(rows.project.title)} is on ${to.name} but couldn't be removed from ${from.name}: ${messageOf(error)}`,
      );
      throw new AppError(
        "INTERNAL",
        `"${String(rows.project.title)}" is on "${to.name}" now, but couldn't be taken off this board: ${messageOf(error)}. ` +
          "It stays read-only here and is taken off when the server starts again.",
      );
    }
    crashAt("removed");
    settleDone(moveId, fromBoard, rows.taskIds);
    from.ctx.services.projects.lockForMove(projectId, null);
    from.ctx.bus.publish({ type: "board.reset" });
    to.ctx.bus.publish({ type: "board.reset" });
    logInfo(log, "boards", `moved the project ${String(rows.project.title)} from ${from.name} to ${to.name}`);

    const targetProject = plan.into ?? projectId;
    return {
      moveId,
      board: { id: toId, name: to.name, path: `${host.scope(toId).pagePath()}/` },
      projectId: targetProject,
      tasks: rows.taskIds.size,
      renumbered: rows.rows.tasks.filter(
        (t) =>
          plan.numbers.get(String(t.id))!.number !== Number(t.number) ||
          plan.numbers.get(String(t.id))!.prefix !== String(t.number_prefix),
      ).length,
      images,
      folders: await carryFolders(from.ctx, to.ctx, projectId, targetProject),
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

  const recover = () => {
    for (const move of host.store.projectMoves.open()) {
      const from = host.moving.contextOf(move.fromBoard);
      const to = host.moving.contextOf(move.toBoard);
      const side = (db: Db, which: "in" | "out") =>
        db.prepare("SELECT 1 FROM project_moves WHERE id = ? AND side = ?").get(move.id, which) !== undefined;
      const now = new Date().toISOString();
      const toName = recordOf(move.toBoard)?.name ?? move.toBoard;
      // While the move stays open, what is left of the project where it was is kept as it is: the lock lived in memory,
      // and a task changed or added there now would be removed with the rest, or never reach the other board. The owner
      // ends it either way: by opening both boards again, or by deleting the copy on the other board to keep this one.
      // Tasks put into a project the other board had keep it company there: only they are deleted to keep this copy.
      const intoTitle = (() => {
        if (move.intoProjectId === null) return null;
        const row = to?.db.prepare("SELECT title FROM projects WHERE id = ?").get(move.intoProjectId) as
          | { title: string }
          | undefined;
        return row?.title ?? "the project they went into";
      })();
      const keepHere =
        intoTitle === null
          ? `delete the project on "${toName}", or that board,`
          : `delete for good (trash, then empty it) the tasks that came into "${intoTitle}" on "${toName}", or that board,`;
      const hold = () =>
        from?.services.projects.lockForMove(
          move.projectId,
          `"${move.projectTitle}" is being moved to "${toName}", so it can't be changed until the move ends. The ` +
            `server finishes it when it next starts with both boards open. To keep it here instead, ${keepHere} and ` +
            "start the server again.",
        );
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
        hold();
        continue;
      }
      try {
        const left = side(from.db, "out");
        // The owner deleted its copy where it went, to keep it here: as if it had never arrived. Put into a project of
        // the other board's, that copy is its tasks there, not the project, which has tasks of its own.
        const moved = (from.db.prepare("SELECT id FROM tasks WHERE project_id = ?").all(move.projectId) as Row[]).map(
          (r) => String(r.id),
        );
        const there =
          move.intoProjectId === null
            ? to.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(move.projectId) !== undefined
            : to.db.prepare(`SELECT 1 FROM tasks WHERE id ${IN}`).get(JSON.stringify(moved)) !== undefined;
        const arrived = side(to.db, "in") && (left || there);
        if (!arrived) {
          // It never committed there, or its copy there was deleted: the project is whole where it was.
          const ids = from.db.prepare("SELECT id FROM tasks WHERE project_id = ?").all(move.projectId) as Array<{
            id: string;
          }>;
          dropImages(
            to.db,
            host.moving.attachmentsDirOf(move.toBoard),
            ids.map((r) => r.id),
          );
          host.store.write(() =>
            host.store.projectMoves.settle(move.id, "undone", "The server stopped during the move", now),
          );
          logInfo(log, "boards", `undid the move of ${move.projectTitle}, which the server stopped in`);
          continue;
        }
        if (!left) {
          const rows = collectProject(from.db, move.projectId);
          const came = to.db.prepare("SELECT tasks FROM project_moves WHERE id = ? AND side = 'in'").get(move.id) as
            | { tasks: number }
            | undefined;
          if (rows.taskIds.size > (came?.tasks ?? 0)) {
            throw new AppError(
              "CONFLICT",
              `"${move.projectTitle}" has tasks the other board didn't receive, so it is kept where it was, locked`,
            );
          }
          const numbers = new Map(
            (
              to.db
                .prepare(`SELECT id, number, number_prefix FROM tasks WHERE id ${IN}`)
                .all(JSON.stringify([...rows.taskIds])) as Row[]
            ).map((t) => [
              String(t.id),
              { prefix: String(t.number_prefix), number: Number(t.number), movedFrom: null },
            ]),
          );
          const plan = { into: move.intoProjectId, numbers } as MovePlan;
          const fromName = recordOf(move.fromBoard)?.name ?? move.fromBoard;
          const sides = sidesOf(
            move.id,
            now,
            { id: move.fromBoard, name: fromName },
            { id: move.toBoard, name: toName },
          );
          const off = new Set(flagsOff(from.db, rows).map((t) => t.id));
          transaction(from.db, () => removeFrom(from.db, rows, plan, sides, { flagsOff: off }));
          logInfo(log, "boards", `finished the move of ${move.projectTitle} to ${toName}, which the server stopped in`);
        }
        const ids = (
          to.db
            .prepare("SELECT id FROM tasks WHERE project_id = ?")
            .all(move.intoProjectId ?? move.projectId) as Array<{ id: string }>
        ).map((r) => r.id);
        settleDone(move.id, move.fromBoard, ids);
      } catch (error) {
        log.warn(`[project moves] couldn't settle the move of ${move.projectTitle}: ${messageOf(error)}`);
        if (host.store.projectMoves.open().some((m) => m.id === move.id)) hold();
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

  return {
    preview,
    movedAway,
    repositoryElsewhere,
    move: async (fromBoard, input, opts = {}) => {
      // What is owed already, told before the move takes its turn: a machine slow to answer holds up no other move.
      try {
        const from = openBoard(fromBoard, "from");
        const rows = collectProject(from.ctx.db, input.projectId);
        await from.ctx.integrations.fleetSync.settleLosses([...rows.taskIds], settleWithin);
      } catch {
        // The move itself says why it can't go.
      }
      return inTurn(() => finishMove(fromBoard, input, opts.actor ?? ACTOR));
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

/** The tasks a moving task has a link with, which stay, by id. */
function otherTasks(db: Db, rows: ProjectRows): (id: string) => Row | undefined {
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
      "SELECT project_title, other_board_name, at FROM project_moves WHERE project_id = ? AND side = 'out' ORDER BY at DESC",
    )
    .get(projectId) as Row | undefined;
  return out
    ? `"${String(out.project_title)}" moved to the board "${String(out.other_board_name)}" on ${String(out.at).slice(0, 10)}.`
    : null;
}

/** One sentence for refusals thrown as an error. */
export const refusalText = (refusals: readonly ProjectMoveRefusal[]): string =>
  refusals.map((r) => (r.items.length > 0 ? `${r.message} ${r.items.join("; ")}.` : r.message)).join(" ");
