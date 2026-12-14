import { randomUUID } from "node:crypto";
import { taskLabel, type HeldEditOp, type MachineCapability, type TaskReference } from "@repo/contracts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import { readTaskState, referenceOf } from "./taskState.ts";
import type { Services } from "./types.ts";
import { notHeldHere } from "./workingCopies.ts";

// Edits to a task a machine holds (docs/features/fleet.md#edits-from-the-board). The machine orders every
// change to it, so an edit made on the board is passed on: the board applies it at once, so the card shows it, and
// queues it for the machine in the same write. The machine's answer comes back through its log, which is what the
// board keeps. Every way of changing a task goes through the service layer, so the methods are wrapped here, once.

type Method = (...args: never[]) => unknown;

interface Route {
  op: HeldEditOp;
  /** The task the call changes, from its arguments; null when it names none this database has. */
  taskOf(args: unknown[]): string | null;
  /**
   * What the machine is sent: the arguments as it should run them (`result` is what the call returned here), and the
   * tasks they point at. Null when the call changed only what the board keeps to itself (the place in a lane, the epic).
   */
  outbound?(args: unknown[], result: unknown): { args: unknown[]; references?: string[] } | null;
}

/** Logbook entries about what only the board decides: they stay when the machine's entries replace an edit's. */
const BOARD_EVENTS: ReadonlySet<string> = new Set([
  "epic_changed",
  "moved_project",
  "archived",
  "unarchived",
  "approved",
]);

/** What only the board decides about a task, even while a machine holds it. */
const BOARD_FIELDS = ["projectId", "archived", "epicId"] as const;

export function routeHeldEdits(
  core: Core,
  services: Services,
  deps: {
    role: "board" | "runner";
    /** Called after an edit is queued, with its machine, so it is sent without waiting for the next poll. */
    onQueued: (machineId: string) => void;
    /**
     * Whether a machine runs Sail for the tasks it holds: only then are its runs retried and dismissed there. A
     * runner from before that leaves its tasks' Sail to the board.
     */
    runsSail?: (machineId: string) => boolean | null;
    /** What a connected machine can do, as it last said; null while unknown. */
    machineCan?: (machineId: string, capability: MachineCapability) => boolean | null;
  },
): void {
  const { repos } = core;
  /** Above zero while a wrapped call runs: what it calls in turn is part of the same edit. */
  let depth = 0;

  const first = (args: unknown[]): string | null => (typeof args[0] === "string" ? args[0] : null);
  const ofStep = (args: unknown[]): string | null => repos.plans.step(String(args[0]))?.taskId ?? null;
  const ofPhase = (args: unknown[]): string | null => repos.plans.phase(String(args[0]))?.taskId ?? null;
  const ofLink = (args: unknown[]): string | null => repos.links.row(String(args[0]))?.task_id ?? null;
  const resolved = (refs: unknown): string[] =>
    Array.isArray(refs) ? refs.map((ref) => services.tasks.resolveId(String(ref))) : [];

  /** The task, when a machine that runs Sail for it holds it (unknown counting as yes, as boardPlacement). */
  const heldBySail = (taskId: string | null | undefined): string | null => {
    const hold = taskId ? repos.holds.get(taskId) : null;
    return hold && deps.runsSail?.(hold.machineId) !== false ? hold.taskId : null;
  };

  /**
   * The task of a run on a task a machine holds: the machine's engine owns that task's work, and has the run too (its
   * own, or the board's from before the hand-over, which came with the task), so a retry or dismiss is made there.
   */
  const ofHeldRun = (args: unknown[]): string | null => heldBySail(repos.sailRuns.get(String(args[0]))?.taskId);

  /**
   * The task of a session Orchestrate asked for, when a machine whose own Sail looks after it holds it: that
   * machine's Task sessions runs it. Otherwise the board's runs it, sending the job to the machine as for any run.
   */
  const ofHeldSessionRequest = (args: unknown[]): string | null => {
    const taskId = (args[0] as { taskId?: unknown } | undefined)?.taskId;
    return typeof taskId === "string" ? heldBySail(taskId) : null;
  };

  type Wrapped = "tasks" | "plans" | "links" | "attention" | "reviews" | "sail" | "taskSessions" | "approvals";
  const routes: { [K in Wrapped]: Record<string, Route> } = {
    tasks: {
      update: {
        op: "tasks.update",
        taskOf: first,
        outbound([id, input, actor]) {
          const sent = { ...(input as Record<string, unknown>) };
          for (const field of BOARD_FIELDS) delete sent[field];
          // By id: the machine may know a blocker under no number at all until this edit tells it.
          const add = resolved(sent.addBlockedBy);
          const remove = resolved(sent.removeBlockedBy);
          if (sent.addBlockedBy) sent.addBlockedBy = add;
          if (sent.removeBlockedBy) sent.removeBlockedBy = remove;
          if (Object.values(sent).every((value) => value === undefined)) return null;
          return { args: [id, sent, actor], references: [...add, ...remove] };
        },
      },
      move: {
        op: "tasks.move",
        taskOf: first,
        outbound([id, input, actor, because]) {
          const { status } = input as { status?: string };
          // Where a card sits in its lane is the board's alone.
          return status === undefined ? null : { args: [id, { status }, actor, because] };
        },
      },
      close: {
        op: "tasks.close",
        taskOf: first,
        outbound(args) {
          const by = (args[1] as { byTaskId?: string }).byTaskId;
          return { args, references: by ? [by] : [] };
        },
      },
      addNote: { op: "tasks.addNote", taskOf: first },
    },
    plans: {
      setPlan: { op: "plans.setPlan", taskOf: first },
      updatePlan: { op: "plans.updatePlan", taskOf: first },
      addPhase: { op: "plans.addPhase", taskOf: first },
      updatePhase: { op: "plans.updatePhase", taskOf: ofPhase },
      deletePhase: { op: "plans.deletePhase", taskOf: ofPhase },
      addSteps: { op: "plans.addSteps", taskOf: ofPhase },
      updateStep: { op: "plans.updateStep", taskOf: ofStep },
      moveStep: { op: "plans.moveStep", taskOf: ofStep },
      deleteStep: { op: "plans.deleteStep", taskOf: ofStep },
    },
    links: {
      add: { op: "links.add", taskOf: first },
      remove: { op: "links.remove", taskOf: ofLink },
      unlink: { op: "links.unlink", taskOf: first },
    },
    attention: {
      request: { op: "attention.request", taskOf: first },
      clear: { op: "attention.clear", taskOf: first },
    },
    // A held task's rounds are opened and run where it is held; what the board's user or an agent here does to them
    // (Run review, a finding resolved or submitted) is passed on like any edit.
    reviews: {
      openRound: { op: "reviews.openRound", taskOf: first },
      submit: { op: "reviews.submit", taskOf: first },
      resolveFinding: { op: "reviews.resolveFinding", taskOf: first },
    },
    // The machine's engine owns the run's work: only a retry there frees its key for that engine to act again.
    sail: {
      retry: { op: "sail.retry", taskOf: ofHeldRun },
      dismiss: { op: "sail.dismiss", taskOf: ofHeldRun },
    },
    // What the machine is told is in the request beside the edit (sync.ts): its own Sail asks before it starts.
    approvals: { approve: { op: "approvals.approve", taskOf: first, outbound: () => ({ args: [] }) } },
    // The request travels with the board's time, so the machine counts its wait from when Orchestrate asked; its id
    // with it (core.newId), so the machine's run has the key the board's would have had.
    taskSessions: {
      request: {
        op: "taskSessions.request",
        taskOf: ofHeldSessionRequest,
        outbound([input, ...rest], result) {
          const { createdAt } = result as { createdAt: string };
          return { args: [{ ...(input as Record<string, unknown>), requestedAt: createdAt }, ...rest] };
        },
      },
    },
  };

  /** What a runner refuses: a change to a task it only refers to, or to what the board keeps to itself. */
  const refuseOnRunner = (route: Route, taskId: string, args: unknown[]): void => {
    const role = repos.workingCopies.get(taskId)?.role;
    const task = repos.tasks.getAny(taskId);
    if (!task) return;
    if (role === "reference") throw notHeldHere(task);
    if (route.op !== "tasks.update") return;
    const input = args[1] as Record<string, unknown>;
    const field = BOARD_FIELDS.find((f) => input[f] !== undefined);
    if (field) {
      const what = { projectId: "project", archived: "archive state", epicId: "epic" }[field];
      throw new AppError("CONFLICT", `${taskLabel(task)}'s ${what} is changed on the board, not on this machine`);
    }
  };

  const wrap =
    (route: Route, original: Method): Method =>
    (...args: unknown[]) => {
      const call = (): unknown => original(...(args as never[]));
      if (depth > 0) return call();
      const taskId = route.taskOf(args);
      if (taskId && deps.role === "runner") refuseOnRunner(route, taskId, args);
      const hold = taskId ? repos.holds.get(taskId) : null;
      if (!taskId || !hold) return call();
      const result = core.write((fx) => {
        const lastEvent = repos.logbook.lastId();
        // As the machine has it, unless an earlier edit already moved the board's copy on.
        const before = repos.tasks.getAny(taskId);
        const base = before && !repos.holds.base(taskId) ? readTaskState(repos, before) : null;
        depth += 1;
        let made: { result: unknown; ids: string[] };
        try {
          made = core.recordIds(call);
        } finally {
          depth -= 1;
        }
        // A trailing argument left out would travel as null and read as given.
        const given = [...args];
        while (given.length > 0 && given.at(-1) === undefined) given.pop();
        const out = route.outbound ? route.outbound(given, made.result) : { args: given };
        // The call may have released the task itself (it can't today); then there is no one to send it to.
        if (out && repos.holds.get(taskId)) {
          const references: TaskReference[] = repos.tasks.getMany([...new Set(out.references ?? [])]).map(referenceOf);
          if (base) repos.holds.setBase(taskId, base);
          repos.holds.insertEdit({
            id: randomUUID(),
            taskId,
            machineId: hold.machineId,
            op: route.op,
            args: out.args,
            ids: made.ids,
            references,
            // What the board wrote for its own part of the edit (the epic) is not the machine's to replace.
            eventIds: repos.logbook
              .after(taskId, lastEvent)
              .filter((e) => !BOARD_EVENTS.has(e.type))
              .map((e) => e.id),
            settledHead: null,
            createdAt: core.now().toISOString(),
          });
          fx.task(taskId);
        }
        return { value: made.result, queued: out !== null };
      });
      if (result.queued) deps.onQueued(hold.machineId);
      return result.value;
    };

  for (const [name, methods] of Object.entries(routes)) {
    const service = services[name as keyof typeof routes] as unknown as Record<string, Method>;
    for (const [method, route] of Object.entries(methods)) {
      service[method] = wrap(route, service[method]!.bind(service));
    }
  }

  const { tasks, projects, holds } = services;
  if (deps.role === "board") waitForHeldTasks(core, services, deps.machineCan);

  // Only a task fresh from an issue import is made an epic; one a machine holds has a plan by then, and stays a task.
  const makeEpic = tasks.makeEpic.bind(tasks);
  tasks.makeEpic = (id, actor) => {
    holds.assertNotHeld([id], "made an epic");
    return makeEpic(id, actor);
  };

  if (deps.role === "runner") {
    // A board's own runner (ADR 0017) has no hand-back pass to wait on, so a project there with held tasks is refused.
    const projectHolds = (id: string, what: string): void => {
      if (repos.holds.countInProject(id) === 0) return;
      throw new AppError(
        "CONFLICT",
        `${projects.get(id).title} has tasks a machine holds, so it can't be ${what}; take them back first`,
      );
    };
    const deleteProject = projects.delete.bind(projects);
    projects.delete = (id, actor) => {
      projectHolds(id, "deleted");
      deleteProject(id, actor);
    };
    const updateProject = projects.update.bind(projects);
    projects.update = (id, input, actor) => {
      if (input.archived === true) projectHolds(id, "archived");
      return updateProject(id, input, actor);
    };
    tasks.createEpic = () => {
      throw new AppError("CONFLICT", "An epic is made on the board, not on a machine it hands tasks to.");
    };
  }
}

/**
 * On a board: archive, unarchive, delete and move to another project on a task a machine holds aren't refused. They
 * wait (services/heldIntents.ts): the call records them and returns at once, the task keeps its place until its machine
 * gives it back, and then they are carried out. The same goes for an epic whose archive, delete or move takes a held
 * task along, and for a project with held tasks: it waits for those tasks.
 */
function waitForHeldTasks(
  core: Core,
  services: Services,
  machineCan?: (machineId: string, capability: MachineCapability) => boolean | null,
): void {
  const { repos } = core;
  const { tasks, projects, heldIntents } = services;
  const held = (ids: readonly string[]): string[] => [...repos.holds.forTasks(ids).keys()];
  /**
   * Only a machine that gives a task back while nothing works on it is asked to by itself; on an older one the action
   * would wait for a pull-back nobody is told to make.
   */
  const assertGivesBack = (taskIds: readonly string[]): void => {
    for (const [taskId, hold] of repos.holds.forTasks(taskIds)) {
      if (machineCan?.(hold.machineId, "releaseIfIdle") !== false) continue;
      const machine = repos.fleet.get(hold.machineId)?.name ?? "Its machine";
      const task = repos.tasks.getAny(taskId);
      const label = task ? taskLabel(task) : "the task";
      throw new AppError(
        "CONFLICT",
        `${machine} runs a version that can't give ${label} back by itself; update it, or take ${label} back first`,
      );
    }
  };
  const childIds = (epicId: string, which: (child: TaskRecord) => boolean = () => true): string[] =>
    repos.tasks
      .childrenOf([epicId])
      .filter(which)
      .map((child) => child.id);
  /** The held tasks an action on `task` waits for: itself, or for an epic the ones of its tasks it takes along. */
  const waitsFor = (task: TaskRecord, which?: (child: TaskRecord) => boolean): string[] => {
    const along = task.kind === "epic" ? held(childIds(task.id, which)) : held([task.id]);
    assertGivesBack(along);
    return along;
  };
  /** Refuses a move now that would be refused once the task is back: the same checks the update makes. */
  const checkMove = (projectId: string, epicId: string | null | undefined): void => {
    services.projects.get(projectId);
    if (!epicId) return;
    const epic = repos.tasks.get(tasks.resolveId(epicId));
    if (!epic || epic.kind !== "epic") throw new AppError("VALIDATION", `${epicId} is not an epic`);
    if (epic.projectId !== projectId) {
      throw new AppError("VALIDATION", `Epic ${taskLabel(epic)} is in another project`);
    }
    if (epic.archivedAt !== null)
      throw new AppError("VALIDATION", `Epic ${taskLabel(epic)} is archived; unarchive it first`);
  };

  const updateTask = tasks.update.bind(tasks);
  // One write: an update whose other fields are refused leaves nothing waiting.
  tasks.update = (ref, input, actor) =>
    core.write(() => {
      const task = repos.tasks.get(tasks.resolveId(ref));
      if (!task) return updateTask(ref, input, actor);
      const rest = { ...input };
      let waited = false;
      if (input.archived === false) {
        // Unarchiving what waits to be archived takes the archive back.
        if (heldIntents.cancelOn(task.id, "archive", actor) && task.archivedAt === null) {
          delete rest.archived;
          waited = true;
        }
      } else if (input.archived === true && task.archivedAt === null) {
        // An epic with open tasks is refused as before, by the update itself; what it takes along is Done.
        const open = task.kind === "epic" && childIds(task.id, (c) => c.archivedAt === null && c.status !== "done");
        if (!(open && open.length > 0)) {
          const along = waitsFor(task, (c) => c.archivedAt === null);
          if (along.length > 0) {
            heldIntents.record(along, task.id, "archive", {}, actor);
            delete rest.archived;
            waited = true;
          }
        }
      }
      if (input.projectId !== undefined) {
        if (input.projectId === task.projectId) {
          // Back to where it is: a move waiting is taken back.
          if (heldIntents.cancelOn(task.id, "move_project", actor)) waited = true;
        } else {
          const along = waitsFor(task);
          if (along.length > 0) {
            checkMove(input.projectId, input.epicId);
            heldIntents.record(
              along,
              task.id,
              "move_project",
              { projectId: input.projectId, ...(input.epicId !== undefined ? { epicId: input.epicId } : {}) },
              actor,
            );
            delete rest.projectId;
            delete rest.epicId;
            waited = true;
          }
        }
      }
      if (waited && Object.values(rest).every((value) => value === undefined)) return tasks.detail(task.id);
      return updateTask(ref, rest, actor);
    });

  const deleteTasks = tasks.delete.bind(tasks);
  tasks.delete = (refs, opts, actor) =>
    core.write(() => {
      const now: string[] = [];
      for (const ref of refs) {
        const task = repos.tasks.get(tasks.resolveId(ref));
        // An epic deleted without its tasks leaves them loose, so only one deleted with them waits for them.
        const along = !task ? [] : task.kind === "epic" ? (opts.withTasks ? waitsFor(task) : []) : waitsFor(task);
        if (task && along.length > 0) {
          heldIntents.record(along, task.id, "delete", opts.withTasks ? { withTasks: true } : {}, actor);
        } else {
          now.push(ref);
        }
      }
      return now.length > 0 ? deleteTasks(now, opts, actor) : [];
    });

  // A project's archive or delete waits for every held task of it; tasks made meanwhile go along with it.
  const heldInProject = (projectId: string): string[] => {
    const along = repos.holds.heldInProject(projectId);
    assertGivesBack(along);
    return along;
  };
  const deleteProject = projects.delete.bind(projects);
  // Not in a write of its own: the delete clears the tasks' images after its commit.
  projects.delete = (id, actor = "user") => {
    projects.get(id);
    const along = heldInProject(id);
    if (along.length > 0) heldIntents.recordProject(id, along, "delete_project", actor);
    else deleteProject(id, actor);
  };
  const updateProject = projects.update.bind(projects);
  // One write, as for a task: an update whose other fields are refused leaves nothing waiting.
  projects.update = (id, input, actor = "user") =>
    core.write(() => {
      const project = projects.get(id);
      const rest = { ...input };
      if (input.archived === false) {
        // Unarchiving what waits to be archived takes the archive back.
        if (heldIntents.cancelProject(id, "archive_project", actor) && project.archivedAt === null)
          delete rest.archived;
      } else if (input.archived === true && project.archivedAt === null) {
        const along = heldInProject(id);
        if (along.length > 0) {
          heldIntents.recordProject(id, along, "archive_project", actor);
          delete rest.archived;
        }
      }
      if (Object.values(rest).every((value) => value === undefined)) return projects.get(id);
      return updateProject(id, rest, actor);
    });

  // Auto-archive skips epics with a held task, so this is for one handed over between its pass and its action.
  const archiveFinishedEpic = tasks.archiveFinishedEpic.bind(tasks);
  tasks.archiveFinishedEpic = (id, actor) => {
    const epic = repos.tasks.get(tasks.resolveId(id));
    const open = epic ? childIds(epic.id, (c) => c.archivedAt === null && c.status !== "done") : [];
    const along =
      epic && epic.status === "done" && open.length === 0 ? waitsFor(epic, (c) => c.archivedAt === null) : [];
    if (!epic || along.length === 0) return archiveFinishedEpic(id, actor);
    heldIntents.record(along, epic.id, "archive", {}, actor);
    return childIds(epic.id, (c) => c.archivedAt === null).length;
  };
}
