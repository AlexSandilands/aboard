import { createHash } from "node:crypto";
import {
  movedAwayText,
  taskNumberValue,
  readTaskNumberValue,
  TASK_BUNDLE_TABLES,
  type BackupDiffTask,
  type BackupRow,
  type BoardDump,
  type MovedAway,
  type MovedAwayNow,
  type TaskBundle,
  type TaskNumberValue,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { changesIn } from "../../db/repos/changes.ts";
import { toLink } from "../../db/repos/links.ts";
import { mergeStopLinks } from "../../db/repos/holds.ts";
import { pointerOf, pointersById } from "../../projectMoves/pointers.ts";
import type { ApprovalsService } from "../approvals.ts";
import type { Core, Effects } from "../core.ts";
import { isOwner } from "../requester.ts";
import { syncEpicStatus } from "../tasks.ts";
import { dumpBoard, dumpBoardInPieces } from "./dump.ts";
import { copyAttachmentFiles } from "./files.ts";
import type { NotificationsService } from "../notifications.ts";
import type { ProjectsService } from "../types.ts";
import type { SharedService } from "../shared.ts";
import {
  assertCloudDump,
  assertOwnRows,
  broughtBy,
  restoreBoardLive,
  upgradeDump,
  type LiveRestoreResult,
} from "./restore.ts";
import { insertRows } from "./rows.ts";
import { SHARED_EXPORTED, sharedRowsOf } from "./shared.ts";

export interface RestoreTaskResult {
  taskId: string;
  /** The task's number on this board (`42`, or `"E7"`): the backup's, unless another task holds it by now. */
  number: TaskNumberValue;
}

export interface BackupDiffResult {
  counts: { backup: number; board: number; missing: number; changed: number };
  tasks: BackupDiffTask[];
}

/** A row's JSON with its keys sorted, so the same row compares equal whatever order its columns came in. */
const sortedRow = (row: BackupRow) =>
  JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1))));
/** Who made and approved a task is about this board's gate: a backup from before it differs in nothing else. */
const withoutGate = ({ origin_json: _origin, approval_json: _approval, ...row }: BackupRow): BackupRow => row;

const bundleKey = (bundle: TaskBundle) =>
  [
    sortedRow(withoutGate(bundle.task)),
    ...TASK_BUNDLE_TABLES.map((table) => bundle[table].map(sortedRow).join("\n")),
  ].join("\n\n");

export interface BackupService {
  /** The whole board as a dump (see files.ts for writing it out). */
  dump(): BoardDump;
  /** The same, as the board is at the call, while the server goes on answering. */
  dumpInPieces(): Promise<BoardDump>;
  /** Says something else once a dump would, and may do so before that. Null when it can't tell. */
  changes(): string | null;
  /**
   * Puts one task from a backup back on the live board: its plan, links, labels, reviews and history. Refuses if
   * the task is still on the board unless `force`, which replaces it. Its project must be on the board.
   */
  restoreTask(
    dump: BoardDump,
    number: TaskNumberValue,
    options: {
      force?: boolean;
      actor: string;
      /** The backup folder the dump came from; the task's pasted images are copied from its `attachments/`. */
      attachmentsFrom?: string | null;
    },
  ): RestoreTaskResult;
  /** The backup's tasks that the board doesn't have, or has with other contents, by number. */
  diff(dump: BoardDump): BackupDiffResult;
  /**
   * Replaces the whole live board with the dump (see restoreBoardLive), copies its pasted images back from
   * `attachmentsFrom`, and publishes board.reset.
   */
  restoreBoard(dump: BoardDump, options: { attachmentsFrom: string | null }): LiveRestoreResult;
}

export function createBackupService(
  core: Core,
  attachmentsDir: string,
  deps: {
    notifications: () => NotificationsService;
    /** In the cloud, where a project is named by its repository and has no folder. */
    byRepository?: boolean;
    approvals: Pick<ApprovalsService, "restored" | "recheckTrust">;
    projects: Pick<ProjectsService, "followOnlyMachine">;
    /**
     * Where a task that moved to another board is now, followed across the server's boards; unset, this board's
     * own pointer is taken to be right.
     */
    whereIs?: (ref: string) => MovedAwayNow | null;
    shared: () => SharedService;
    /** Whether the server has no other board, so a restore replaces what they would share too (ADR 0050). */
    onlyBoard?: () => boolean;
  },
): BackupService {
  const { db, repos } = core;
  /**
   * The pointer to where a task moved, while the task is still there. A stale one (the board it went to was restored
   * from before the move, or the task was purged there) stops nothing: the task is on no board, so it can come back.
   */
  const livePointer = (taskId: string): MovedAway | null => {
    const pointer = pointerOf(db, taskId);
    if (!pointer || !deps.whereIs) return pointer;
    const found = deps.whereIs(taskId);
    // Named by the board that has it: one it went on to from a board restored since, which kept no pointer, too.
    // With its number there, which it may have been given on the way.
    if (found?.now) {
      const { boardId, boardName, number, numberPrefix } = found.now;
      return { ...pointer, board: { id: boardId, name: boardName }, toNumber: number, toNumberPrefix: numberPrefix };
    }
    // A board on the list that can't be read may have it: only a look at every board says it is on none.
    return found?.unreadable ? pointer : null;
  };
  /**
   * The project of a task restored without it: one that moved to another board, whose board was since restored from
   * before the move, so the project is on no board, nor the task. It comes back from the backup, as it was there.
   */
  /** Of a project the backup has and the board doesn't, the project here that has its repository, which keeps it out. */
  const repositoryHere = (row: BackupRow): { title: string } | undefined =>
    typeof row.repository === "string"
      ? (db.prepare("SELECT title FROM projects WHERE repository = ?").get(row.repository) as
          | { title: string }
          | undefined)
      : undefined;
  const restoreProjectOf = (backup: BoardDump, number: TaskNumberValue, projectId: string, fx: Effects): void => {
    const row = backup.projects.find((p) => String(p.id) === projectId);
    if (!row) throw new AppError("NOT_FOUND", `Task #${number}'s project (${projectId}) is not on the board`);
    const same = repositoryHere(row);
    if (same) {
      throw new AppError(
        "CONFLICT",
        `Task #${number}'s project isn't on the board, and the project "${same.title}" has its repository: move the task there instead`,
      );
    }
    // A board found by repository keeps no folder of this computer's, nor the key made of one.
    insertRows(db, "projects", [
      { ...row, ...(deps.byRepository ? { workspace_root: null, workspace_key: null } : {}) },
    ]);
    fx.project(projectId);
  };
  return {
    dump: () => dumpBoard(db, core.server.db),
    dumpInPieces: () => dumpBoardInPieces(db, core.server.db),
    changes() {
      const board = changesIn(db)();
      if (board === null) return null;
      // Of the server's database only what a dump has: when a backup last ran is there too.
      const { settings, ...shared } = sharedRowsOf(core.server.db);
      const rows = [settings.filter(({ key }) => SHARED_EXPORTED.has(String(key))), shared];
      return `${board}/${createHash("sha256").update(JSON.stringify(rows)).digest("base64url")}`;
    },
    diff(dump) {
      const backup = upgradeDump(dump);
      const board = dumpBoard(db, core.server.db);
      const onBoard = new Map(board.tasks.map((b) => [String(b.task.id), bundleKey(b)]));
      const inTrash = new Set(board.tasks.filter((b) => b.task.deleted_at != null).map((b) => String(b.task.id)));
      const movedAway = new Map(
        [...pointersById(db).keys()].flatMap((id) => {
          const pointer = livePointer(id);
          return pointer ? [[id, pointer] as const] : [];
        }),
      );
      const boardProjects = new Set(board.projects.map((p) => String(p.id)));
      // One that isn't here comes back with its task, unless a project here has its repository (`restoreProjectOf`).
      for (const p of backup.projects)
        if (!boardProjects.has(String(p.id)) && !repositoryHere(p)) boardProjects.add(String(p.id));
      const projectNames = new Map(
        [...backup.projects, ...board.projects].map((p) => [String(p.id), String(p.title)] as const),
      );
      const tasks = backup.tasks.flatMap((bundle): BackupDiffTask[] => {
        const id = String(bundle.task.id);
        const current = onBoard.get(id);
        if (current === bundleKey(bundle)) return [];
        const projectId = String(bundle.task.project_id);
        const deletedSince = inTrash.has(id) && bundle.task.deleted_at == null;
        return [
          {
            number: taskNumberValue({
              number: Number(bundle.task.number),
              numberPrefix: String(bundle.task.number_prefix ?? ""),
            }),
            taskId: id,
            title: String(bundle.task.title),
            status: String(bundle.task.status),
            kind: String(bundle.task.kind ?? "task"),
            projectName: projectNames.get(projectId) ?? null,
            projectOnBoard: boardProjects.has(projectId),
            change: current === undefined || deletedSince ? "missing" : "changed",
            movedAway: current === undefined ? (movedAway.get(id) ?? null) : null,
          },
        ];
      });
      return {
        counts: {
          backup: backup.tasks.length,
          board: board.tasks.length,
          missing: tasks.filter((t) => t.change === "missing").length,
          changed: tasks.filter((t) => t.change === "changed").length,
        },
        tasks,
      };
    },
    restoreBoard(dump, { attachmentsFrom }) {
      if (deps.byRepository) assertCloudDump(dump);
      const server = core.server.db === db ? null : { db: core.server.db, alone: deps.onlyBoard?.() ?? false };
      const result = restoreBoardLive(db, dump, core.now(), server);
      deps.approvals.restored();
      // After the approvals are for the machines the backup names: moving a project carries its own along.
      deps.projects.followOnlyMachine();
      // It may have switches of an automation that was deleted since, or that never was on this server.
      deps.shared().catchUp();
      copyAttachmentFiles(
        dump.tasks.flatMap((b) => b.task_attachments),
        attachmentsFrom,
        attachmentsDir,
      );
      core.bus.publish({ type: "board.reset" });
      return result;
    },
    restoreTask(dump, number, { force = false, actor, attachmentsFrom = null }) {
      // Before the write: upgrading an older dump runs its own transaction on a scratch database.
      const current = upgradeDump(dump);
      // By prefix and number: #7 and a machine's #E7 are two tasks.
      const wanted = readTaskNumberValue(number);
      const bundle = wanted
        ? current.tasks.find(
            (b) => b.task.number === wanted.number && String(b.task.number_prefix ?? "") === wanted.prefix,
          )
        : undefined;
      if (!bundle || !wanted) throw new AppError("NOT_FOUND", `Task #${number} is not in this backup`);
      assertOwnRows(bundle);
      const taskId = String(bundle.task.id);
      // A second copy here would put one task on two boards; its project's backup is the other board's to restore.
      const moved = repos.tasks.getAny(taskId) ? null : livePointer(taskId);
      if (moved)
        throw new AppError("CONFLICT", `${movedAwayText(moved)} It lives there now, so it isn't restored here.`);
      const events = current.logbook_entries.filter((e) => e.task_id === taskId).map(({ id: _id, ...event }) => event);

      return core.write((fx) => {
        // Before it is deleted: where the task came from is what this board recorded, in the trash too.
        const replaced = repos.tasks.getAny(taskId);
        // Tasks closed against the one being replaced; deleting it nulls their pointer, so it's put back after.
        let closedAgainst: string[] = [];
        // Likewise an epic's tasks, whose parent_id deleting it nulls.
        let children: string[] = [];
        // What blocks it and what it blocks: kept as they are now when replacing, else taken from the backup.
        let relations = current.task_relations.filter((r) => r.blocker_id === taskId || r.blocked_id === taskId);
        // The machines that held it or were still to give it up: deleting it ends that, and they must still be told to
        // stop and push, as for a task taken back (docs/features/fleet.md#the-old-machine-gives-up).
        const holder = repos.holds.get(taskId)?.machineId;
        const toTell = [
          ...new Set([...(holder ? [holder] : []), ...repos.holds.lostOf(taskId), ...repos.holds.goneOf(taskId)]),
        ];
        // Its links as they are now, which they are told to stop: the backup's copy may lack a session going there.
        // With what an earlier restore saved for each machine still to be told: deleting the task drops that record.
        const linksNow = toTell.length > 0 ? repos.links.forTasks([taskId]).map(toLink) : [];
        const linksBefore = new Map(
          toTell.map((m) => [m, mergeStopLinks(linksNow, repos.holds.loss(taskId, m)?.links ?? [])]),
        );
        if (repos.tasks.get(taskId)) {
          if (!force) throw new AppError("CONFLICT", `Task #${number} is still on the board. Use force to replace it.`);
          closedAgainst = repos.tasks.resolvedBy([taskId]).map((t) => t.id);
          children = repos.tasks.childIdsAny(taskId);
          relations = repos.relations.forTasks([taskId]).map((r) => ({
            blocker_id: r.blockerId,
            blocked_id: r.blockedId,
            created_at: r.createdAt,
            actor: r.actor,
          }));
          repos.tasks.delete(taskId);
        } else if (repos.tasks.getAny(taskId)) {
          // In the trash here: the backup's copy replaces it, and keeps its number. An epic keeps its tasks, those
          // deleted with it included, so they can still come back into it.
          children = repos.tasks.childIdsAny(taskId);
          repos.tasks.delete(taskId);
        }
        const projectId = String(bundle.task.project_id);
        const projectMissing = !repos.projects.get(projectId);
        if (projectMissing) restoreProjectOf(current, number, projectId, fx);
        // A stale pointer to where it went (livePointer): it lives here again.
        db.prepare("DELETE FROM moved_tasks WHERE task_id = ?").run(taskId);
        // Ended here, not by the cascade, so a start still on its way to the holder sees it (holds.generation). A restore
        // refused after this rolls the generation back with the write (`onRollback`), so the start goes on.
        if (holder) repos.holds.delete(taskId);
        // Restoring a task brings it back to the board, even one that was in the backup's trash.
        const task: BackupRow = {
          ...bundle.task,
          deleted_at: null,
          // A backup's word on who made and approved a task counts when the owner is the one restoring it.
          ...(deps.byRepository && !isOwner()
            ? {
                origin_json: replaced
                  ? replaced.origin && JSON.stringify(replaced.origin)
                  : JSON.stringify(broughtBy(bundle)),
                approval_json: null,
              }
            : {}),
        };
        // Another task took its number since: it gets the next one, of the board's counter or of its machine's.
        if (repos.tasks.byNumberAny(wanted.number, wanted.prefix)) {
          task.number = wanted.prefix ? repos.tasks.nextMachineNumber(wanted.prefix) : repos.tasks.nextNumber();
        } else if (wanted.prefix) repos.tasks.raiseMachineCounter(wanted.prefix, wanted.number);
        else db.prepare("UPDATE counters SET value = max(value, ?) WHERE name = 'task_number'").run(wanted.number);
        if (task.resolved_by_task_id && !repos.tasks.get(String(task.resolved_by_task_id))) {
          task.resolved_by_task_id = null;
        }
        // Back into its epic only if that is still an epic in the same project; otherwise it comes back loose.
        const epic = task.parent_id ? repos.tasks.get(String(task.parent_id)) : null;
        if (task.parent_id && (epic?.kind !== "epic" || epic.projectId !== projectId)) task.parent_id = null;

        insertRows(db, "tasks", [task]);
        for (const table of TASK_BUNDLE_TABLES) insertRows(db, table, bundle[table]);
        insertRows(db, "logbook_entries", events);
        // Only to tasks still on the board, and not where it would now close a loop.
        for (const r of relations) {
          const [blocker, blocked] = [String(r.blocker_id), String(r.blocked_id)];
          if (!repos.tasks.get(blocker) || !repos.tasks.get(blocked) || repos.relations.path(blocked, blocker))
            continue;
          repos.relations.add(blocker, blocked, String(r.created_at), String(r.actor));
          fx.task(blocker === taskId ? blocked : blocker);
        }
        for (const id of closedAgainst) {
          db.prepare("UPDATE tasks SET resolved_by_task_id = ? WHERE id = ?").run(taskId, id);
          fx.task(id);
        }
        for (const id of children) {
          // A task that moved to another project since the backup stays loose: an epic's tasks share its project.
          if (repos.tasks.getAny(id)?.projectId === projectId) {
            db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(taskId, id);
          }
          fx.task(id);
        }
        const lostAt = core.now().toISOString();
        for (const machineId of toTell) {
          // One loss to tell it of now: the task is back, so it is no longer gone there.
          repos.holds.deleteGone(taskId, machineId);
          if (repos.fleet.get(machineId)) {
            repos.holds.setLost({ taskId, machineId, lostAt }, linksBefore.get(machineId) ?? []);
          }
        }
        fx.log(taskId, actor, "restored", { backupNumber: number });
        // A restored epic, or the epic a task came back into, takes its status from its tasks as they are now.
        syncEpicStatus(repos, taskId, actor, fx);
        if (task.parent_id) syncEpicStatus(repos, String(task.parent_id), actor, fx);
        copyAttachmentFiles(bundle.task_attachments, attachmentsFrom, attachmentsDir);
        // A backup's approval by a machine's trust holds only as far as that trust does now, and has since: the check a
        // change of trust runs, in this write, so the task is never published approved (R1).
        deps.approvals.recheckTrust();
        // As after a whole restore: a project from before the only machine joined runs there, its approvals moved along.
        if (projectMissing) deps.projects.followOnlyMachine();
        return { taskId, number: taskNumberValue({ number: Number(task.number), numberPrefix: wanted.prefix }) };
      });
    },
  };
}
