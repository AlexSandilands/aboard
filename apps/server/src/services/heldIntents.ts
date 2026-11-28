import { randomUUID } from "node:crypto";
import { taskLabel, type HeldIntent, type HeldIntentAction, type TaskDetail } from "@repo/contracts";
import type { HeldIntentArgs, HeldIntentRecord } from "../db/repos/holds.ts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import type { Services } from "./types.ts";

// Archive, delete and move on a task a machine holds (docs/features/remote-machines.md#archiving-deleting-and-moving-a-held-task).
// Only the board can do them, and doing them under the machine would take the task out from under it, so they wait:
// the board takes the task back once nothing works on it there (integrations/machines/sync.ts), then carries them out
// here, in the order they were asked. Taking it back by hand, by force too, carries them out the same way.

/** Who carries out a waiting action, when the activity log names nobody. */
const BOARD_ACTOR = "board";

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
   * any more (the epic got an open task since, say) says why in the target's activity. Never throws.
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
    return (hold && repos.machines.get(hold.machineId)?.name) || "its machine";
  };

  /** Removes the groups of these rows, marking their tasks so open boards update. */
  const dropGroups = (rows: readonly HeldIntentRecord[], fx: { task(id: string): void }): void => {
    for (const groupId of new Set(rows.map((r) => r.groupId))) {
      for (const member of repos.holds.intentGroup(groupId)) fx.task(member.taskId);
      repos.holds.deleteIntentGroup(groupId);
    }
  };

  const cancelOn: HeldIntentsService["cancelOn"] = (targetId, action, actor) =>
    core.write((fx) => {
      const rows = repos.holds.intentsOn([targetId]).filter((r) => action === null || r.action === action);
      if (rows.length === 0) return false;
      dropGroups(rows, fx);
      for (const a of new Set(rows.map((r) => r.action))) fx.log(targetId, actor, "intent_cancelled", { action: a });
      fx.task(targetId);
      return true;
    });

  const carryOut = (row: HeldIntentRecord): void => {
    const s = services();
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
          repos.holds.insertIntent({ id: randomUUID(), groupId, taskId, targetId, action, args, actor, requestedAt });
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

    cancelOn,

    cancel(taskId, intentId, actor) {
      const row = repos.holds.intent(intentId);
      if (!row || row.taskId !== taskId) throw new AppError("NOT_FOUND", "Nothing waits for that any more");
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
      for (const taskId of repos.holds.releasedWithIntents()) {
        for (const row of repos.holds.intentsFor([taskId])) {
          // An epic's archive, delete or move waits for every held task it takes along: the last one back does it.
          const stillHeld = repos.holds
            .intentGroup(row.groupId)
            .some((member) => member.taskId !== taskId && repos.holds.get(member.taskId));
          core.write((fx) => {
            if (stillHeld) repos.holds.deleteIntent(row.id);
            else repos.holds.deleteIntentGroup(row.groupId);
            fx.task(taskId);
            // The epic's card lists the held tasks it still waits for.
            fx.task(row.targetId);
          });
          if (stillHeld) continue;
          try {
            carryOut(row);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            try {
              core.write((fx) => {
                if (!repos.tasks.get(row.targetId)) return;
                fx.log(row.targetId, BOARD_ACTOR, "intent_failed", { action: row.action, reason });
                fx.task(row.targetId);
              });
            } catch {
              // The target went meanwhile: nothing to say it on.
            }
          }
        }
      }
    },
  };
}
