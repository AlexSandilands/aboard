import { createHash } from "node:crypto";
import {
  isGated,
  notStartedYet,
  taskLabel,
  type ApprovalHow,
  type CameFrom,
  type CopiedApproval,
  type TaskDetail,
  type TaskOrigin,
} from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";
import type { StoredApproval, TaskRecord } from "../db/repos/tasks.ts";
import { AppError } from "../errors.ts";
import type { Core, Effects, WriteMarks } from "./core.ts";
import { currentRequester, isOwner } from "./requester.ts";

// The approval gate of a board in the cloud (docs/features/cortex.md#approval, ADR 0030). Agents and the connector may
// make any task and flag it for Sail; nothing starts on it until the owner has said yes, which is recorded here with the
// credential it came with. A machine of such a board keeps the same record of the tasks it holds, on the board's word.

/** What the owner reads before saying yes, as one fingerprint: the title, the description and the plan, without its progress. */
export function contentOf(repos: Repos, task: TaskRecord): string {
  const steps = repos.plans.stepsFor([task.id]);
  const phases = repos.plans
    .phasesFor([task.id])
    .map((phase) => [phase.title, steps.filter((s) => s.phaseId === phase.id).map((s) => s.title)]);
  return createHash("sha256")
    .update(JSON.stringify([task.title, task.description ?? "", task.planContext ?? "", phases]))
    .digest("base64url");
}

export interface ApprovalsService {
  /** Whether this server has the gate: a cloud board, and a machine of one. */
  on(): boolean;
  /** What a task made now gets: where it came from, and an approval when the owner makes it themselves. */
  forNew(made: { imports: string | null; cameFrom: CameFrom | undefined }): Pick<TaskRecord, "origin" | "approval">;
  /**
   * Records the owner's yes on a task: from the board, signed in, or passed on by the connector. Refused for
   * every other credential, since an agent could otherwise approve what it wrote itself.
   */
  approve(taskId: string): TaskDetail;
  /**
   * Asked before anything starts on a task. The owner's own Start approves it; for anyone else a task without the
   * owner's approval throws NEEDS_APPROVAL.
   */
  start(taskId: string): void;
  /** Throws NEEDS_APPROVAL for a task the owner hasn't approved. Changes nothing. */
  assertApproved(taskId: string): void;
  /** The approval as a held task's machine is told it; undefined on a server without the gate. */
  toMachine(taskId: string): CopiedApproval | null | undefined;
  /**
   * A machine's side: takes the board's word on a task it holds. Inside the write that changed the task, if one did.
   * A yes to other text than the task has here is left out.
   */
  fromBoard(taskId: string, approval: CopiedApproval | null): void;
  /**
   * A machine's log entry was written over its task. `plan`: what it says of the plan, `echoed` for the outcome of a
   * plan this board sent there, `written` for one written there. `behind`: edits made here hadn't reached it yet.
   */
  replayed(taskId: string, entry: { plan: "echoed" | "written" | null; behind: boolean }): void;
  /** Fills in what was approved for tasks from before the gate: at start, and after a restore. */
  seal(): void;
  /** After a restore: only the owner's keeps the approvals the backup has. */
  restored(): void;
}

export function createApprovalsService(
  core: Core,
  deps: { role: "board" | "runner" | "cortex"; detail: (taskId: string) => TaskDetail },
): ApprovalsService {
  const { repos } = core;
  const inCloud = deps.role === "cortex";
  /** Tasks in the current write whose `plan_set` came from the board, or is the machine's answer to an edit of it. */
  const echoes = new Set<string>();
  /** Tasks in the current write with a plan written on their machine, whatever else in it was an echo. */
  const rewritten = new Set<string>();
  /** Tasks in the current write whose machine hasn't taken every edit made here: its copy is behind, not changed. */
  const behind = new Set<string>();

  /** A machine decides neither the project nor where a task runs, and names projects by ids of its own. */
  const placeOf = (task: TaskRecord): string | null =>
    inCloud ? `${task.projectId}\n${task.runOn ?? repos.projects.get(task.projectId)?.runOn ?? ""}` : null;

  const sealed = (task: TaskRecord, approval: StoredApproval): StoredApproval => ({
    ...approval,
    content: contentOf(repos, task),
    place: placeOf(task),
    drifted: false,
  });

  const refusal = (task: TaskRecord): AppError =>
    new AppError(
      "NEEDS_APPROVAL",
      `${taskLabel(task)} needs approval: nothing starts on it until the user has read it and approved it, with Start on ` +
        "the board or by telling their connector. Don't start it another way.",
    );

  /**
   * Before every write commits: a task not started yet loses its approval when what was approved changes, unless the
   * owner made the change. One that has started keeps it, marked, so moving it back doesn't pass for the approved one.
   */
  const review = ({ tasks, replanned }: WriteMarks, fx: Effects): void => {
    const owner = isOwner();
    for (const task of repos.tasks.getMany(tasks)) {
      const { approval } = task;
      if (!approval || task.kind === "epic" || behind.has(task.id)) continue;
      const started = !notStartedYet(task.status);
      const next = sealed(task, approval);
      const changed =
        approval.content !== next.content ||
        approval.place !== next.place ||
        rewritten.has(task.id) ||
        (replanned.includes(task.id) && !echoes.has(task.id));
      if (approval.drifted ? started : !changed) continue;
      if (approval.drifted || (!owner && !started)) {
        repos.tasks.setApproval(task.id, null);
        // A machine's own log would reach the board as news of its own, which says it already.
        if (inCloud) fx.log(task.id, currentRequester()?.name ?? "board", "approval_cancelled");
        else fx.task(task.id);
      } else repos.tasks.setApproval(task.id, owner ? next : { ...approval, drifted: true });
    }
    echoes.clear();
    rewritten.clear();
    behind.clear();
  };

  const on = (): boolean => repos.gated();
  core.beforeCommit((marks, fx) => {
    if (on()) review(marks, fx);
  });

  const taskOf = (id: string): TaskRecord => {
    const task = repos.tasks.get(id);
    if (!task) throw new AppError("NOT_FOUND", `Task not found: ${id}`);
    return task;
  };

  const record = (task: TaskRecord, how: ApprovalHow): void =>
    core.write((fx) => {
      const by = currentRequester();
      const at = core.now().toISOString();
      repos.tasks.setApproval(task.id, sealed(task, { how, by, at, content: null, place: null, drifted: false }));
      fx.log(task.id, how === "start" ? "user" : (by?.name ?? "user"), "approved", { how });
    });

  const service: ApprovalsService = {
    on,

    forNew({ imports, cameFrom }) {
      const by = currentRequester();
      // A machine's board records where its tasks came from; here, the machine only knows nobody approved them.
      if (!inCloud) return { origin: null, approval: null };
      const maker = by ?? { kind: "board" as const, id: null, name: null };
      const origin: TaskOrigin = imports
        ? { kind: "import", id: null, name: imports, cameFrom: cameFrom ?? null }
        : { ...maker, cameFrom: cameFrom ?? null };
      if (origin.kind !== "owner" || cameFrom) return { origin, approval: null };
      const at = core.now().toISOString();
      // What was approved is filled in before the write commits, once the plan is there.
      return { origin, approval: { how: "own", by, at, content: null, place: null, drifted: false } };
    },

    approve(taskId) {
      const by = currentRequester();
      if (!inCloud) throw new AppError("VALIDATION", "Only a board in the cloud has tasks to approve");
      if (by?.kind !== "owner" && by?.kind !== "connector") {
        throw new AppError(
          "NEEDS_APPROVAL",
          "Only the user approves a task, signed in on the board or through their connector. Ask them to",
        );
      }
      const task = taskOf(taskId);
      if (!isGated(task)) {
        const why =
          task.kind === "epic"
            ? "is an epic: approve its tasks"
            : task.manual
              ? "is a manual task, which nothing starts"
              : "is finished or archived";
        throw new AppError("VALIDATION", `${taskLabel(task)} ${why}`);
      }
      // Said again, it stays as first recorded, unless the task has changed since.
      if (!task.approval || task.approval.drifted) record(task, by.kind === "owner" ? "start" : "spoken");
      return deps.detail(taskId);
    },

    start(taskId) {
      if (!on()) return;
      const task = taskOf(taskId);
      if (!isGated(task)) return;
      if (inCloud && isOwner()) {
        if (!task.approval || task.approval.drifted) service.approve(taskId);
      } else service.assertApproved(taskId);
    },

    assertApproved(taskId) {
      if (!on()) return;
      const task = taskOf(taskId);
      if (!isGated(task)) return;
      if (!task.approval) throw refusal(task);
      // Moved out of Planned by an agent and rewritten there, without ever having been started on a machine.
      if (inCloud && task.approval.drifted && !task.ranOn) throw refusal(task);
    },

    toMachine(taskId) {
      if (!inCloud) return undefined;
      const task = repos.tasks.getAny(taskId);
      if (!task?.approval) return null;
      return { content: contentOf(repos, task) };
    },

    fromBoard(taskId, approval) {
      if (deps.role !== "runner") return;
      core.write((fx) => {
        const task = repos.tasks.getAny(taskId);
        if (!task) return;
        const content = contentOf(repos, task);
        if (!approval) repos.tasks.setApproval(taskId, null);
        else if (approval.content === content) {
          const at = core.now().toISOString();
          repos.tasks.setApproval(taskId, {
            how: "start",
            by: null,
            at,
            content,
            place: placeOf(task),
            drifted: false,
          });
          echoes.add(taskId);
        }
        fx.task(taskId);
      });
    },

    replayed(taskId, entry) {
      if (entry.plan) (entry.plan === "echoed" ? echoes : rewritten).add(taskId);
      // Several entries can come in one write: the last one says where the machine stands.
      if (entry.behind) behind.add(taskId);
      else behind.delete(taskId);
    },

    seal() {
      // A machine's too: the tasks it held when it was updated.
      if (deps.role === "board") return;
      const tasks = repos.tasks.unsealed();
      if (tasks.length === 0) return;
      core.write(() => {
        for (const task of tasks) repos.tasks.setApproval(task.id, sealed(task, task.approval!));
      });
    },

    restored() {
      if (!inCloud) return;
      if (!isOwner()) core.write(() => repos.tasks.clearApprovals());
      service.seal();
    },
  };
  service.seal();
  return service;
}
