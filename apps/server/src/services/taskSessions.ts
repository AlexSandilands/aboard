import {
  agentAtWorkOn,
  isUnapproved,
  SAIL_ACTIVE_STATUSES,
  SAIL_ACTOR,
  SAIL_TASK_SESSIONS,
  taskLabel,
  type SailRun,
  type MachineCapability,
  type TaskSummary,
} from "@repo/contracts";
import type { TaskSessionRequest } from "../db/repos/taskSessionRequests.ts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import type { ProjectsService, TasksService } from "./types.ts";

export type { TaskSessionRequest };

/** How long after a session was asked for on a task another one is refused. */
export const TASK_SESSION_COOLDOWN_MS = 60 * 60_000;

/** How long a request waits for its run (held by quiet hours, a cap, or the concurrency limit) before it is dropped. */
export const TASK_SESSION_REQUEST_TTL_MS = 2 * 60 * 60_000;

/** How long after a request its run can be retried (retry_sail_run frees its key, and the request runs again). */
export const TASK_SESSION_RETRY_MS = 24 * 60 * 60_000;

/** The longest note Orchestrate can hand a session. */
export const TASK_SESSION_NOTE_MAX = 4_000;

/**
 * Why a new agent session can't start on the task now, or null when it can. The same rules refuse the tool and make
 * the run skip a request whose task moved on while it waited. `nowhere` is why a session would have no place to work
 * (`TaskSessionsService.nowhere`). `runs` are the task's Sail runs (without the run asking, when one is), newest first.
 */
export function sessionRefusal(
  task: TaskSummary,
  nowhere: string | null,
  runs: readonly SailRun[],
  now: number,
): string | null {
  const ref = taskLabel(task);
  if (task.kind === "epic") return `${ref} is an epic: start sessions on its tasks`;
  if (task.manual) return `${ref} is a manual task, the user's own to-do: leave it alone`;
  if (task.archivedAt !== null) return `${ref} is archived`;
  if (task.status === "planned") {
    return `${ref} is in Planned, which Start planned starts: if its start failed, retry_sail_run("${ref}", "start_planned")`;
  }
  if (task.status !== "in_progress" && task.status !== "review") {
    return `${ref} is in ${task.status === "done" ? "Done" : "Backlog"}: sessions start only on tasks In Progress or in Review`;
  }
  if (task.blocked) return `${ref} is blocked by unfinished tasks`;
  if (isUnapproved(task)) return `${ref} needs approval, which only the user gives`;
  if (nowhere) return nowhere;
  const working = agentAtWorkOn(task, now);
  if (working) {
    return working.kind === "t3_thread"
      ? `${ref} already has a T3 thread working on it: send it a message with message_task_thread("${ref}", ...) instead`
      : `${ref} already has an agent session working on it`;
  }
  // A review or a fix going on may change what is left to do; the session would race it.
  if (runs.some((r) => !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status))) {
    return `a Sail run is working on ${ref} now`;
  }
  return null;
}

export interface RequestTaskSessionInput {
  /** The task's id. */
  taskId: string;
  note: string;
  actor: string;
  /** The project the asking run is bound to: a task in any other is refused. */
  projectId: string;
  requestedByRunId?: string | null;
  /**
   * When the board asked, on a machine replaying the board's request: its 2h wait counts from then, and the request
   * keeps the board's time.
   */
  requestedAt?: string;
  /** The Task sessions run passing the request on (`passOn`): not itself a reason to refuse it. */
  passedOnBy?: string;
}

/** The connected machine holding a task whose own Sail looks after it. */
export interface TaskHolder {
  id: string;
  name: string;
}

/**
 * Orchestrate's requests for a new agent session on a task (docs/features/sail.md#task-sessions). The tool records
 * one; the Task sessions automation turns each into one Sail run, under the engine's switches, pause, quiet hours
 * and caps.
 */
export interface TaskSessionsService {
  /**
   * Records a request, or throws CONFLICT with the reason the session can't start. On a task a machine holds whose
   * own Sail looks after it, the request is passed to that machine (`passedTo`; services/heldEdits.ts queues the
   * call for it), which replays it under the same id and runs it; one whose version can't is refused here.
   */
  request(input: RequestTaskSessionInput): TaskSessionRequest;
  get(id: string): TaskSessionRequest | null;
  /** Requests made in the last TASK_SESSION_RETRY_MS that weren't dropped, oldest first. */
  open(): TaskSessionRequest[];
  /** Marks the request taken up by the run (again, for a retry); false when it was dropped. */
  take(id: string, runId: string): boolean;
  /**
   * Drops a waiting request with the reason, and notes it on the task so the next Orchestrate run knows no session
   * came; false when it no longer waited.
   */
  drop(id: string, reason: string): boolean;
  /**
   * Drops a waiting request with a note saying why and to ask again, and forgets it, so the once-an-hour rule doesn't
   * hold the next ask: for a request that could never run where it is (its task went to or came back from a machine).
   */
  forget(id: string, reason: string): void;
  /**
   * In the cloud: the request's task has just gone to a machine, so the request goes there too, and that machine's Task
   * sessions runs it. Throws CONFLICT when the session can't start there.
   */
  passOn(id: string, runId: string): void;
  /** The run that took the request up started nothing, through no fault of the request's: it waits again. */
  putBack(id: string): void;
  /** Why a session on the task would have no place to work, or null. */
  nowhere(taskId: string): string | null;
  /**
   * The board's side of a hold ending: the task's requests passed to the machine that never came back as a run. After
   * a release the machine's log is complete, so they are the board's to run again (on their own two hours); after a
   * forced or lost one the machine may have started them unseen, so they are forgotten with a note instead.
   */
  takeBack(taskId: string, machineId: string, opts: { forced: boolean }): void;
  /** The connected machine holding the task whose own Sail looks after it, or null. */
  holder(taskId: string): TaskHolder | null;
  /**
   * The name of the connected machine holding the task whose own Sail looks after it, or null. The board doesn't
   * run its automations on such a task (sail/placement.ts): the machine's Task sessions runs what was passed to
   * it, and a request the board took up itself would never run.
   */
  heldElsewhere(taskId: string): string | null;
}

export function createTaskSessionsService(
  core: Core,
  deps: {
    tasks: () => TasksService;
    projects: ProjectsService;
    runsForTask: (taskId: string) => SailRun[];
    /** The connected machine holding the task whose own Sail looks after it (boardPlacement's rule), or null. */
    holder: (taskId: string) => TaskHolder | null;
    /** A cloud server's: the machine the task runs on, or null without one. Sessions work there and nowhere else. */
    machineOf?: (taskId: string) => string | null;
    /** The service as everyone calls it, whose edits to a held task go to its machine (services/heldEdits.ts). */
    self: () => TaskSessionsService;
    /** Whether a machine said it can do `capability`; null while unknown (it hasn't answered yet). */
    machineCan?: (machineId: string, capability: MachineCapability) => boolean | null;
  },
): TaskSessionsService {
  const { repos } = core;
  const dropRequest = (id: string, reason: string): boolean => {
    const dropped = core.write((fx) => {
      const done = repos.taskSessionRequests.drop(id, core.now().toISOString(), reason);
      if (done) fx.sail();
      return done;
    });
    const request = dropped ? repos.taskSessionRequests.get(id) : null;
    if (request && repos.tasks.get(request.taskId)) {
      deps
        .tasks()
        .addNote(request.taskId, `Sail dropped Orchestrate's request for a new session: ${reason}.`, SAIL_ACTOR);
    }
    return dropped;
  };
  const forget = (id: string, reason: string): void => {
    const request = repos.taskSessionRequests.get(id);
    if (!request) return;
    core.write((fx) => {
      repos.taskSessionRequests.delete(id);
      fx.sail();
    });
    if (!repos.tasks.get(request.taskId)) return;
    deps
      .tasks()
      .addNote(
        request.taskId,
        `Sail dropped Orchestrate's request for a new session: ${reason}. Ask again if the task is still stalled.`,
        SAIL_ACTOR,
      );
  };
  const nowhere = (taskId: string): string | null => {
    const task = deps.tasks().summary(taskId);
    if (deps.machineOf) {
      if (repos.holds.get(taskId) || deps.machineOf(taskId)) return null;
      return `${taskLabel(task)} has no machine to run on, which only the user chooses`;
    }
    const project = deps.projects.get(task.projectId);
    if (project.workspaceRoot || project.t3ProjectId) return null;
    return `${project.title} has neither a folder nor a T3 project for a session to work in`;
  };
  return {
    request(input) {
      const tasks = deps.tasks();
      const task = tasks.summary(input.taskId);
      const now = core.now().getTime();
      if (task.projectId !== input.projectId) {
        throw new AppError("CONFLICT", `${taskLabel(task)} isn't in the project this run looks after`);
      }
      const note = input.note.trim();
      if (!note) throw new AppError("VALIDATION", "Say what the session should do");
      if (note.length > TASK_SESSION_NOTE_MAX) {
        throw new AppError("VALIDATION", `Keep the note under ${TASK_SESSION_NOTE_MAX} characters`);
      }
      const askedAt = input.requestedAt ?? new Date(now).toISOString();
      // Replayed on a machine that was away for longer than the request may wait: nothing runs it, and the next
      // Orchestrate run is told so.
      const expired = now - Date.parse(askedAt) > TASK_SESSION_REQUEST_TTL_MS;
      if (!expired) {
        const runs = deps.runsForTask(task.id).filter((r) => r.id !== input.passedOnBy);
        const refusal = sessionRefusal(task, nowhere(task.id), runs, now);
        if (refusal) throw new AppError("CONFLICT", `Not started: ${refusal}.`);
      }
      const holder = deps.holder(task.id);
      // A machine that answered without the capability runs a version from before it: it would refuse the edit.
      if (holder && deps.machineCan?.(holder.id, "taskSessions") === false) {
        throw new AppError(
          "CONFLICT",
          `Not started: ${taskLabel(task)} is held by ${holder.name}, whose version can't start the sessions ` +
            "Orchestrate asks for (the user can update it). Message the task's thread, or request_attention if " +
            "nothing is working on it.",
        );
      }
      const since = new Date(now - TASK_SESSION_COOLDOWN_MS).toISOString();
      const recent = expired ? undefined : repos.taskSessionRequests.forTaskSince(task.id, since)[0];
      if (recent) {
        const at = recent.createdAt.slice(11, 16);
        throw new AppError(
          "CONFLICT",
          `Not started: a session was already asked for on ${taskLabel(task)} at ${at} UTC. ` +
            "Give it time, and look again on a later run: one session per task per hour.",
        );
      }
      const request = {
        // Through core.newId, so a machine replaying the request names it the same: one task_sessions:<id> key.
        id: core.newId(),
        taskId: task.id,
        projectId: task.projectId,
        note,
        actor: input.actor,
        requestedByRunId: input.requestedByRunId ?? null,
        createdAt: askedAt,
        passedTo: holder?.id ?? null,
      };
      core.write((fx) => {
        repos.taskSessionRequests.insert(request);
        // A pass picks it up.
        if (!holder) fx.sail();
      });
      // Through the task service, so a held task's note goes to its machine (with the request, when it is passed on:
      // the machine adds it as it replays the request, and its log replaces the one shown here).
      // One passed on has its note already, which went with the task.
      if (!input.passedOnBy) {
        tasks.addNote(task.id, `Orchestrate asked for a new agent session on this task:\n\n${note}`, input.actor);
      }
      if (expired) {
        dropRequest(
          request.id,
          `it reached this machine more than ${TASK_SESSION_REQUEST_TTL_MS / 3_600_000} hours after Orchestrate asked`,
        );
      }
      return repos.taskSessionRequests.get(request.id)!;
    },
    get: (id) => repos.taskSessionRequests.get(id),
    open: () => repos.taskSessionRequests.open(new Date(core.now().getTime() - TASK_SESSION_RETRY_MS).toISOString()),
    take(id, runId) {
      return core.write((fx) => {
        const taken = repos.taskSessionRequests.take(id, runId);
        if (taken) fx.sail();
        return taken;
      });
    },
    drop: (id, reason) => dropRequest(id, reason),
    forget,
    passOn(id, runId) {
      const request = repos.taskSessionRequests.get(id);
      if (!request) return;
      core.write(() => {
        repos.taskSessionRequests.delete(id);
        deps.self().request({
          taskId: request.taskId,
          note: request.note,
          actor: request.actor,
          projectId: request.projectId,
          requestedByRunId: request.requestedByRunId,
          requestedAt: request.createdAt,
          passedOnBy: runId,
        });
      });
    },
    putBack(id) {
      core.write((fx) => {
        repos.taskSessionRequests.untake(id);
        fx.sail();
      });
    },
    nowhere,
    takeBack(taskId, machineId, { forced }) {
      const name = repos.fleet.get(machineId)?.name ?? "the machine";
      for (const request of repos.taskSessionRequests.passedTo(taskId, machineId)) {
        // The machine took it up: its run came back, and is what counts.
        if (repos.sailRuns.exists(SAIL_TASK_SESSIONS, taskSessionKey(request.id), false)) continue;
        if (forced) forget(request.id, `the task came back from ${name} before its session was known to start`);
        else if (core.now().getTime() - Date.parse(request.createdAt) > TASK_SESSION_REQUEST_TTL_MS) {
          // Past its two hours, the machine dropped it with a note already: closed here without another.
          core.write(() => {
            repos.taskSessionRequests.drop(request.id, core.now().toISOString(), `it waited too long on ${name}`);
          });
        } else {
          core.write((fx) => {
            repos.taskSessionRequests.reopen(request.id);
            fx.sail();
          });
        }
      }
    },
    holder: (taskId) => deps.holder(taskId),
    heldElsewhere: (taskId) => deps.holder(taskId)?.name ?? null,
  };
}

/** The automation's dedupe key for a request: one run per request. */
export const taskSessionKey = (requestId: string): string => `${SAIL_TASK_SESSIONS}:${requestId}`;
