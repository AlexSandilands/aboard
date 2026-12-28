import {
  approvingWith,
  type ModelChoice,
  type TaskGate,
  type TaskOperationChoice,
  type TaskOperationId,
  type TaskOperationModelsInput,
  type TaskStatus,
} from "@repo/contracts";

/**
 * What may happen to a task without a person: Sail starts it (Start planned tasks), a local review round opens
 * when it moves to Review (Auto-review, a switch in the Local review section), and its PR merges (merge_task_pr).
 */
export type MayFlag = "start" | "review" | "merge";

/** The switches of the Sail section: Auto-review lives with Local review. */
export const MAY_FLAGS: ReadonlyArray<{ flag: Exclude<MayFlag, "review">; label: string; hint: string }> = [
  { flag: "start", label: "Sail may start it", hint: "Start planned tasks may start this task once it is planned" },
  {
    flag: "merge",
    label: "Sail may merge it",
    hint: "This task's pull request may merge into main without you: by Sail's Merge ready PRs (with Into main on) or an agent's merge_task_pr",
  },
];

/**
 * Which switches are on. Start and merge are on only when the task says so: their Default never acts, so it reads as off.
 * Review follows the board's Auto-review setting while the task doesn't say.
 */
export function mayState(
  task: { sail: boolean | null; autoReview: boolean | null; autoMerge: boolean | null },
  globalReview: boolean,
): Record<MayFlag, boolean> {
  return { start: task.sail === true, review: task.autoReview ?? globalReview, merge: task.autoMerge === true };
}

/** The update a change in the Sail or Local review section sends, so each control writes its own field. */
export type AutomationChange =
  | { setting: "may"; flag: MayFlag; on: boolean }
  | { setting: "reviewModel"; model: ModelChoice | null }
  | { setting: "operationModel"; op: TaskOperationId; choice: TaskOperationChoice | null };

/** A task as the owner sees it: its gate's version is what their Sail-on or move into Planned approves. */
type Seen = { gate?: Pick<TaskGate, "version"> | null; status?: TaskStatus };

/**
 * Turning Sail on or off for a task. On approves the task as the owner sees it (docs/features/cortex.md#approval): the
 * server approves only that version, so a task that changed since keeps waiting.
 */
export const sailUpdate = (task: Seen, on: boolean): { sail: true | null; approving?: string } =>
  on ? { sail: true, ...approvingWith(task) } : { sail: null };

/**
 * Moving a task. Into Planned approves it as the owner sees it, as turning Sail on does; reordering a card that is
 * already there approves nothing.
 */
export const moveUpdate = <S extends TaskStatus>(task: Seen, status: S): { status: S; approving?: string } =>
  status === "planned" && task.status !== "planned" ? { status, ...approvingWith(task) } : { status };

function mayUpdate(flag: MayFlag, on: boolean, globalReview: boolean, task: Seen) {
  switch (flag) {
    case "start":
      return sailUpdate(task, on);
    case "merge":
      return { autoMerge: on ? true : null };
    case "review":
      return { autoReview: on === globalReview ? null : on };
  }
}

/**
 * The task fields a change writes. The data keeps its Default / On / Off, but the switches show only on and off: turning
 * one off goes back to Default (null), which acts the same as Off for start and merge and follows the board for
 * review. Review is stored as an explicit choice only when it differs from the board's setting.
 */
export function automationUpdate(
  change: AutomationChange,
  globalReview: boolean,
  task: Seen = {},
):
  | { sail: boolean | null; approving?: string }
  | { autoMerge: boolean | null }
  | { autoReview: boolean | null }
  | { reviewModel: ModelChoice | null }
  | { operationModels: TaskOperationModelsInput } {
  switch (change.setting) {
    case "may":
      return mayUpdate(change.flag, change.on, globalReview, task);
    case "reviewModel":
      return { reviewModel: change.model };
    case "operationModel":
      // Only this operation's pick: the others are left as they are.
      return { operationModels: { [change.op]: change.choice } };
  }
}
