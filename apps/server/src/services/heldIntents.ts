import { randomUUID } from "node:crypto";
import { taskLabel, type HeldIntent, type HeldIntentAction, type Requester, type TaskDetail } from "@repo/contracts";
import type { HeldIntentArgs, HeldIntentRecord } from "../db/repos/holds.ts";
import { AppError } from "../errors.ts";
import type { Core, Effects } from "./core.ts";
import { asRequester, currentRequester } from "./requester.ts";
import type { Services } from "./types.ts";

// Archive, delete and move on a task a machine holds (docs/features/fleet.md#archiving-deleting-and-moving-a-held-task).
// Only the board can do them, and doing them under the machine would take the task out from under it, so they wait:
// the board takes the task back once nothing works on it there (integrations/fleet/sync.ts), then carries them out
// here, in the order they were asked. Taking it back by hand, by force too, carries them out the same way.
//
// A project's archive or delete waits the same way, for each of its held tasks: one row per held task, in one group,
// with the task as its target and the project in `args.projectId`. So it needed no migration: `target_id` still names
// a task (its foreign key and cascade hold), and the last task back carries it out as for an epic.

/** Who carries out a waiting action, when the Logbook names nobody. */
const BOARD_ACTOR = "board";
/** Whose an action is that was asked for before that was recorded, or by nobody in particular. */
const NOBODY: Requester = { kind: "board", id: null, name: null };

/** The actions done to a project rather than to the task they wait for. */
export type ProjectIntentAction = "archive_project" | "delete_project";
const PROJECT_ACTIONS: ReadonlySet<HeldIntentAction> = new Set<HeldIntentAction>(["archive_project", "delete_project"]);
export const isProjectAction = (action: HeldIntentAction): action is ProjectIntentAction => PROJECT_ACTIONS.has(action);

export interface HeldIntentsService {
  /**
   * Records that `action` is to be done to `targetId` once the machine gives back each of `heldTaskIds` (the target
   * itself, or the held tasks of an epic it takes along). Asking again for what already waits changes nothing; a new
   * move replaces the one waiting.
   */
  record(
    heldTaskIds: readonly string[],
    targetId: string,
    action: HeldIntentAction,
    args: HeldIntentArgs,
    actor: string,
  ): void;
  /**
   * Records that the project is to be archived or deleted once the machines give back each of `heldTaskIds`, its held
   * tasks. Asking again changes nothing, nor does an archive while a delete waits; a delete replaces a waiting archive.
   */
  recordProject(projectId: string, heldTaskIds: readonly string[], action: ProjectIntentAction, actor: string): void;
  /** Takes back the project's waiting archive or delete (of `action`, or either): its tasks stay held, as they were. */
  cancelProject(projectId: string, action: ProjectIntentAction | null, actor: string): boolean;
  /** Takes back what waits to be done to `targetId` (of `action`, or all of it): its task stays held, as it was. */
  cancelOn(targetId: string, action: HeldIntentAction | null, actor: string): boolean;
  /** Takes back one waiting action (and those recorded with it), from the task panel. */
  cancel(taskId: string, intentId: string, actor: string): TaskDetail;
  /** What waits for these held tasks, for their summaries, by task. */
  waitingFor(taskIds: readonly string[]): Map<string, HeldIntent[]>;
  /** Of these tasks, the ones a delete waits to be done to. */
  deleting(targetIds: readonly string[]): string[];
  /**
   * Carries out what waited for tasks no machine holds any more, in the order it was asked. One that can't be done
   * any more (the epic got an open task since, say) says why in the target's Logbook. Never throws.
   */
  applyDue(): void;
}

/** A waiting action as a task's summary shows it. */
export const heldIntentOf = (row: HeldIntentRecord): HeldIntent => ({
  id: row.id,
  action: row.action,
  targetId: row.targetId,
  ...(row.args.projectId ? { projectId: row.args.projectId } : {}),
  requestedAt: row.requestedAt,
});

export function createHeldIntentsService(core: Core, services: () => Services): HeldIntentsService {
  const { repos } = core;

  const machineOf = (taskId: string): string => {
    const hold = repos.holds.get(taskId);
    return (hold && repos.fleet.get(hold.machineId)?.name) || "its machine";
  };

  /**
   * Removes the groups of these rows, marking their tasks (and project, for a project's action) so open boards update.
   * Returns the rows removed.
   */
  const dropGroups = (rows: readonly HeldIntentRecord[], fx: Effects): HeldIntentRecord[] => {
    const dropped: HeldIntentRecord[] = [];
    for (const groupId of new Set(rows.map((r) => r.groupId))) {
      for (const member of repos.holds.intentGroup(groupId)) {
        fx.task(member.taskId);
        if (isProjectAction(member.action) && member.args.projectId) fx.project(member.args.projectId);
        dropped.push(member);
      }
      repos.holds.deleteIntentGroup(groupId);
    }
    return dropped;
  };

  /** Cancels a project's action: said on each held task it waited for, since a project has no activity of its own. */
  const dropProjectRows = (rows: readonly HeldIntentRecord[], fx: Effects, actor: string): void => {
    for (const member of dropGroups(rows, fx)) {
      fx.log(member.taskId, actor, "intent_cancelled", {
        action: member.action,
        ...(member.args.projectId ? { project: member.args.projectId } : {}),
      });
    }
  };

  const cancelProject: HeldIntentsService["cancelProject"] = (projectId, action, actor) =>
    core.write((fx) => {
      const rows = repos.holds.intentsForProjects([projectId]).filter((r) => action === null || r.action === action);
      if (rows.length === 0) return false;
      dropProjectRows(rows, fx, actor);
      return true;
    });

  const cancelOn: HeldIntentsService["cancelOn"] = (targetId, action, actor) =>
    core.write((fx) => {
      const rows = repos.holds.intentsOn([targetId]).filter((r) => action === null || r.action === action);
      if (rows.length === 0) return false;
      const project = rows.filter((r) => isProjectAction(r.action));
      if (project.length > 0) dropProjectRows(project, fx, actor);
      const own = rows.filter((r) => !isProjectAction(r.action));
      if (own.length > 0) {
        dropGroups(own, fx);
        for (const a of new Set(own.map((r) => r.action))) fx.log(targetId, actor, "intent_cancelled", { action: a });
      }
      fx.task(targetId);
      return true;
    });

  const carryOut = (row: HeldIntentRecord): void => {
    const s = services();
    // A project's action is done to the project, whatever became of the task it waited for (deleted with an action
    // of its own first, say).
    if (row.action === "archive_project" || row.action === "delete_project") {
      const project = row.args.projectId ? repos.projects.get(row.args.projectId) : null;
      // Gone already: nothing left to do to it.
      if (!project) return;
      if (row.action === "delete_project") s.projects.delete(project.id, row.actor);
      else if (project.archivedAt === null) s.projects.update(project.id, { archived: true }, row.actor);
      return;
    }
    const target = repos.tasks.get(row.targetId);
    // Gone already (deleted here meanwhile): nothing left to do to it.
    if (!target) return;
    switch (row.action) {
      case "archive":
        if (target.archivedAt === null) s.tasks.update(target.id, { archived: true }, row.actor);
        return;
      case "delete":
        s.tasks.delete([target.id], { withTasks: row.args.withTasks ?? false }, row.actor);
        return;
      case "move_project":
        if (row.args.projectId && row.args.projectId !== target.projectId) {
          s.tasks.update(
            target.id,
            { projectId: row.args.projectId, ...(row.args.epicId !== undefined ? { epicId: row.args.epicId } : {}) },
            row.actor,
          );
        }
        return;
    }
  };

  /**
   * Settles one waiting row of a task no machine holds any more: drops it, or its whole group once no other member is
   * held, and then carries the action out. True when it was carried out (or tried).
   */
  const settle = (row: HeldIntentRecord): boolean => {
    // An epic's or a project's action waits for every held task it takes along: the last one back does it.
    const stillHeld = repos.holds
      .intentGroup(row.groupId)
      .some((member) => member.taskId !== row.taskId && repos.holds.get(member.taskId));
    core.write((fx) => {
      if (stillHeld) repos.holds.deleteIntent(row.id);
      else repos.holds.deleteIntentGroup(row.groupId);
      fx.task(row.taskId);
      // The epic's card lists the held tasks it still waits for, and a project's settings the same.
      fx.task(row.targetId);
      if (isProjectAction(row.action) && row.args.projectId) fx.project(row.args.projectId);
    });
    if (stillHeld) return false;
    try {
      asRequester(row.requester ?? NOBODY, () => carryOut(row));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        core.write((fx) => {
          if (!repos.tasks.get(row.targetId)) return;
          fx.log(row.targetId, BOARD_ACTOR, "intent_failed", {
            action: row.action,
            reason,
            ...(isProjectAction(row.action) && row.args.projectId ? { project: row.args.projectId } : {}),
          });
          fx.task(row.targetId);
        });
      } catch {
        // The target went meanwhile: nothing to say it on.
      }
    }
    return true;
  };

  return {
    record(heldTaskIds, targetId, action, args, actor) {
      core.write((fx) => {
        const target = repos.tasks.get(targetId);
        if (!target) throw new AppError("NOT_FOUND", `Task ${targetId} not found`);
        const waiting = repos.holds.intentsOn([targetId]).filter((r) => r.action === action);
        if (action === "move_project") {
          // The last move asked for wins.
          dropGroups(waiting, fx);
        } else if (waiting.length > 0) {
          return;
        }
        const groupId = randomUUID();
        const requestedAt = core.now().toISOString();
        for (const taskId of new Set(heldTaskIds)) {
          const requester = currentRequester();
          repos.holds.insertIntent({
            id: randomUUID(),
            groupId,
            taskId,
            targetId,
            action,
            args,
            actor,
            requester,
            requestedAt,
          });
          fx.task(taskId);
        }
        fx.log(targetId, actor, "intent_waiting", {
          action,
          machine: machineOf(heldTaskIds[0] ?? targetId),
          ...(args.projectId ? { to: args.projectId } : {}),
          ...(heldTaskIds.some((id) => id !== targetId)
            ? { tasks: repos.tasks.getMany([...heldTaskIds]).map((t) => taskLabel(t)) }
            : {}),
        });
        fx.task(targetId);
      });
    },

    recordProject(projectId, heldTaskIds, action, actor) {
      core.write((fx) => {
        const project = repos.projects.get(projectId);
        if (!project) throw new AppError("NOT_FOUND", `Project ${projectId} not found`);
        const waiting = repos.holds.intentsForProjects([projectId]);
        // Asked again, or an archive while a delete waits (the delete does more): nothing changes.
        if (waiting.some((r) => r.action === action || r.action === "delete_project")) return;
        // A delete replaces a waiting archive, which it makes moot.
        dropGroups(waiting, fx);
        const groupId = randomUUID();
        const requestedAt = core.now().toISOString();
        for (const taskId of new Set(heldTaskIds)) {
          repos.holds.insertIntent({
            id: randomUUID(),
            groupId,
            taskId,
            targetId: taskId,
            action,
            args: { projectId },
            actor,
            requester: currentRequester(),
            requestedAt,
          });
          fx.log(taskId, actor, "intent_waiting", { action, machine: machineOf(taskId), project: projectId });
          fx.task(taskId);
        }
        fx.project(projectId);
      });
    },

    cancelProject,

    cancelOn,

    cancel(taskId, intentId, actor) {
      const row = repos.holds.intent(intentId);
      if (!row || row.taskId !== taskId) throw new AppError("NOT_FOUND", "Nothing waits for that any more");
      if (isProjectAction(row.action) && row.args.projectId) {
        cancelProject(row.args.projectId, row.action, actor);
        return services().tasks.detail(taskId);
      }
      core.write((fx) => {
        dropGroups([row], fx);
        fx.log(row.targetId, actor, "intent_cancelled", { action: row.action });
        fx.task(row.targetId);
      });
      return services().tasks.detail(taskId);
    },

    waitingFor(taskIds) {
      const out = new Map<string, HeldIntent[]>();
      if (taskIds.length === 0) return out;
      for (const row of repos.holds.intentsFor(taskIds)) {
        const list = out.get(row.taskId) ?? [];
        list.push(heldIntentOf(row));
        out.set(row.taskId, list);
      }
      return out;
    },

    deleting(targetIds) {
      const rows = repos.holds.intentsOn(targetIds).filter((r) => r.action === "delete");
      return [...new Set(rows.map((r) => r.targetId))];
    },

    applyDue() {
      const released = repos.holds.releasedWithIntents();
      // Every released task's own actions first, then the projects': a move out asked after its project's delete takes
      // the task out of the way of that delete, even when another task of the project came back in the same pass (a
      // machine removed, a restart, one log read ending several holds). The project rows are read now: a task's own
      // delete would cascade them away, and the project's action must still be done.
      const projectRows = repos.holds.intentsFor(released).filter((r) => isProjectAction(r.action));
      for (const taskId of released) {
        for (const row of repos.holds.intentsFor([taskId]).filter((r) => !isProjectAction(r.action))) settle(row);
      }
      // A group is carried out once, by the first of its rows here whose other members are all back.
      const done = new Set<string>();
      for (const taskId of released) {
        for (const row of projectRows.filter((r) => r.taskId === taskId)) {
          if (!done.has(row.groupId) && settle(row)) done.add(row.groupId);
        }
      }
    },
  };
}
