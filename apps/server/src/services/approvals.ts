import { createHash, randomUUID } from "node:crypto";
import {
  ANY_MACHINE,
  isGated,
  notStartedYet,
  RUN_HERE,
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

const fingerprint = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

/** What the owner reads before saying yes, as one fingerprint: the title, the description and the plan, without its progress. */
export function contentOf(repos: Repos, task: TaskRecord): string {
  const steps = repos.plans.stepsFor([task.id]);
  const phases = repos.plans
    .phasesFor([task.id])
    .map((phase) => [phase.title, steps.filter((s) => s.phaseId === phase.id).map((s) => s.title)]);
  return fingerprint([task.title, task.description ?? "", task.planContext ?? "", phases]);
}

/**
 * The machine chosen for the task's epic, a cloud board's; null for none, and always on any other board, where an epic
 * has no choice. `here` is a task's alone, as resolveRunOn reads it.
 */
const epicMachine = (repos: Repos, task: Pick<TaskRecord, "parentId">): string | null => {
  if (!repos.inCloud || !task.parentId) return null;
  const runOn = repos.tasks.getAny(task.parentId)?.runOn ?? null;
  return runOn === RUN_HERE ? null : runOn;
};

/**
 * The machine chosen for the task, or for its epic, or for its project; empty for none. Any machine is a choice (`any`):
 * the machine the board picks when the task goes is no change of it (ADR 0039).
 */
const machineFor = (repos: Repos, task: TaskRecord): string =>
  task.runOn ?? epicMachine(repos, task) ?? repos.projects.get(task.projectId)?.runOn ?? "";

const placeText = (projectId: string, machine: string): string => `${projectId}\n${machine}`;

/** Where the task goes when it starts: its project, and its machine. */
const placeOn = (repos: Repos, task: TaskRecord): string => placeText(task.projectId, machineFor(repos, task));

/**
 * The owner gave a project another default machine than `before`, inside the write that did: what they approved for the
 * old one is approved for the new one. The finished and started tasks too, which the change doesn't mark: else the
 * next thing an agent does to one would pass for a change of machine.
 */
export function approveDefaultMachine(repos: Repos, projectId: string, before: string | null): void {
  const old = placeText(projectId, before ?? "");
  for (const task of repos.tasks.list({ projectId, includeArchived: true })) {
    if (task.runOn !== null || epicMachine(repos, task) !== null || task.approval?.place !== old) continue;
    repos.tasks.setApproval(task.id, { ...task.approval, place: placeOn(repos, task) });
  }
}

/**
 * The owner gave an epic another machine than `before`, inside the write that did: what they approved of its tasks that
 * follow it, for the machine they went to before, is approved for the new one, as for a project's (approveDefaultMachine).
 */
export function approveEpicMachine(repos: Repos, epicId: string, before: string | null): void {
  for (const task of repos.tasks.childrenOf([epicId])) {
    if (task.runOn !== null || !task.approval) continue;
    const old = placeText(task.projectId, before ?? repos.projects.get(task.projectId)?.runOn ?? "");
    if (task.approval.place !== old) continue;
    repos.tasks.setApproval(task.id, { ...task.approval, place: placeOn(repos, task) });
  }
}

/**
 * The owner put the install of the machine `gone` in another's place, inside the write that did: tasks approved for it
 * are approved for that one. `gone` is nobody's id any more, so each is where its place now says.
 */
export function approveMachineReplaced(repos: Repos, gone: string): void {
  for (const task of repos.tasks.list({ includeArchived: true })) {
    if (task.approval?.place !== placeText(task.projectId, gone)) continue;
    repos.tasks.setApproval(task.id, { ...task.approval, place: placeOn(repos, task) });
  }
}

/**
 * Whether the owner's yes covers nothing a start would use: there is none, or the task was moved out of Planned and
 * rewritten with no agent ever started on what was approved. Having been on a machine doesn't count: it can wait there.
 */
export const isUncovered = ({ approval }: TaskRecord): boolean => !approval || (approval.drifted && !approval.begun);

/**
 * `TaskGate.version`: what a yes to the task would approve now. The steps' notes are in it too. They are where progress
 * is written, so a change to them cancels no approval, but nobody should say yes to notes they haven't seen.
 */
export function versionOf(
  repos: Repos,
  task: TaskRecord,
  phases: ReadonlyArray<{ title: string; steps: ReadonlyArray<{ title: string; notes: string | null }> }>,
): string | null {
  if (!isUncovered(task)) return null;
  const plan = phases.map((phase) => [phase.title, phase.steps.map((s) => [s.title, s.notes ?? ""])]);
  const text = [task.title, task.description ?? "", task.planContext ?? "", plan, task.projectId];
  // Apart, so that picking a machine while reading a task doesn't take over a text changed meanwhile (approvingFrom).
  return `${fingerprint(text).slice(0, TEXT_LENGTH)}.${fingerprint(machineFor(repos, task)).slice(0, MACHINE_LENGTH)}`;
}
/** Long enough that nobody writes another text with the same one, short enough for an agent to copy. */
const TEXT_LENGTH = 16;
/** Nobody picks a machine's id, so this only has to tell the owner's few apart. */
const MACHINE_LENGTH = 6;

/** A yes just given: what it is for is filled in as it is written. */
const UNREAD = { content: null, place: null, drifted: false, begun: false } as const;

/** A machine's: the yes whose task was changed there since, so the board's older word on it doesn't bring it back. */
const overruledKey = (taskId: string): string => `overruled:${taskId}`;
const overruled = (approval: Pick<CopiedApproval, "at">, content: string): string => `${approval.at}\n${content}`;

export interface ApprovalsService {
  /** Whether this server has the gate: a cloud board, and a machine of one. */
  on(): boolean;
  /** What a task made now gets: where it came from, and an approval when the owner makes it themselves. */
  forNew(made: { imports: string | null; cameFrom: CameFrom | undefined }): Pick<TaskRecord, "origin" | "approval">;
  /**
   * Records the owner's yes on a task: from the board, signed in, or passed on by the connector. Refused for
   * every other credential, since an agent could otherwise approve what it wrote itself. `seen` is the `gate.version`
   * they were shown: a task that has changed since throws CONFLICT.
   */
  approve(taskId: string, seen: string): TaskDetail;
  /**
   * Asked before anything starts on a task. The owner's own start approves what they were looking at (`seen`, as for
   * `approve`). Anyone else may only send a task the owner approved to the machine it is set to run on (`machineId`):
   * a thread's first message is written by whoever starts it, so nobody else starts one.
   */
  start(taskId: string, opts: { seen?: string | undefined; machineId?: string }): void;
  /** Throws NEEDS_APPROVAL on a cloud board for anyone but the owner, who alone moves a held task to another machine. */
  assertMayReassign(taskId: string): void;
  /** Throws NEEDS_APPROVAL for a task the owner hasn't approved, whatever its status. Changes nothing. */
  assertApproved(taskId: string): void;
  /** The approval as a held task's machine is told it; undefined on a server without the gate. */
  toMachine(taskId: string): CopiedApproval | null | undefined;
  /**
   * A machine's side: takes the board's word on a task it holds. Inside the write that changed the task, if one did.
   * A yes to other text than the task has here is left out. `handedOver`: the task comes with it.
   */
  fromBoard(taskId: string, approval: CopiedApproval | null, opts?: { handedOver: boolean }): void;
  /**
   * A machine's log entry was written over its task. `plan`: what it says of the plan, `echoed` for the outcome of a
   * plan this board sent there, `written` for one written there. `behind`: edits made here hadn't reached it yet.
   * `begun`: the approval an agent there has started under.
   */
  replayed(
    taskId: string,
    entry: { plan: "echoed" | "written" | null; behind: boolean; begun: string | null | undefined },
  ): void;
  /** Fills in what was approved for tasks from before the gate: at start, and after a restore. */
  seal(): void;
  /** After a restore: only the owner's keeps the approvals the backup has. */
  restored(): void;
}

export function createApprovalsService(
  core: Core,
  deps: {
    role: "board" | "runner" | "cortex";
    detail: (taskId: string) => TaskDetail;
    /** Called once an approval is queued for a machine, so it is sent without waiting for the next poll. */
    onQueued?: (machineId: string) => void;
  },
): ApprovalsService {
  const { repos } = core;
  const inCloud = deps.role === "cortex";
  /** Tasks in the current write whose `plan_set` came from the board, or is the machine's answer to an edit of it. */
  const echoes = new Set<string>();
  /** Tasks in the current write with a plan written on their machine, whatever else in it was an echo. */
  const rewritten = new Set<string>();
  /** Tasks in the current write whose machine hasn't taken every edit made here: its copy is behind, not changed. */
  const behind = new Set<string>();
  /** A machine's: tasks the current write changes on the board's word, so what it does to them is no agent's work here. */
  const sentHere = new Set<string>();
  /** Machines with an approval to send once the current write commits. */
  const queued = new Set<string>();

  /** A machine decides neither the project nor where a task runs, and names projects by ids of its own. */
  const placeOf = (task: TaskRecord): string | null => (inCloud ? placeOn(repos, task) : null);

  /**
   * Has the machine holding a task hear what became of its approval: that can change without an edit of the task's own
   * to carry it. What is sent is read as it goes (`toMachine`), so nothing is in the edit itself.
   */
  const tell = (taskId: string): void => {
    const hold = inCloud ? repos.holds.get(taskId) : null;
    if (!hold) return;
    repos.holds.insertEdit({
      id: randomUUID(),
      taskId,
      machineId: hold.machineId,
      op: "approvals.changed",
      args: [],
      ids: [],
      references: [],
      eventIds: [],
      settledHead: null,
      createdAt: core.now().toISOString(),
    });
    queued.add(hold.machineId);
  };

  const sealed = (task: TaskRecord, approval: StoredApproval): StoredApproval => ({
    ...approval,
    content: contentOf(repos, task),
    place: placeOf(task),
    drifted: false,
  });

  const refusal = (task: TaskRecord): AppError =>
    new AppError(
      "NEEDS_APPROVAL",
      `${taskLabel(task)} needs approval: nothing starts on it until the user has read it and approved it, by starting ` +
        "a thread from its hand-off menu on the board or by telling their connector. Don't start it another way.",
    );

  const ownersOnly = (what: string): AppError =>
    new AppError("NEEDS_APPROVAL", `Only the user ${what}, signed in on the board`);

  const assertSeen = (task: TaskRecord, seen: string | undefined): void => {
    if (seen === deps.detail(task.id).gate?.version) return;
    throw new AppError(
      "CONFLICT",
      `${taskLabel(task)} changed since it was read, so it isn't approved. ` +
        (isOwner()
          ? "Close this, read what it says now and start it again."
          : "Read it again, and ask the user again."),
    );
  };

  /**
   * Before every write commits: a task not started yet loses its approval when what was approved changes, unless the
   * owner made the change. One that has started keeps it, marked, so moving it back doesn't pass for the approved one.
   */
  const review = ({ tasks, replanned, workedOn }: WriteMarks, fx: Effects): void => {
    const owner = isOwner();
    for (const task of repos.tasks.getMany(tasks)) {
      if (!task.approval) continue;
      const started = !notStartedYet(task.status);
      // Agents start on machines only, and only there can one be told from a task somebody moved. On Cortex the machine
      // keeps no copy and passes its agents' calls on as itself (ADR 0042): the one the task runs on vouches for its own
      // agent, nobody else's credential does. One that was rewritten first has nothing approved to start on.
      const by = currentRequester();
      const fromItsMachine = inCloud
        ? by?.kind === "runner" && by.id !== null && by.id === repos.holds.get(task.id)?.machineId
        : !sentHere.has(task.id);
      const begins = fromItsMachine && !task.approval.drifted && workedOn.includes(task.id);
      const approval = { ...task.approval, begun: started && (task.approval.begun || begins) };
      // A plan written on its machine is a change however far behind the rest of the machine's copy is.
      if (task.kind === "epic" || (behind.has(task.id) && !rewritten.has(task.id))) continue;
      const next = sealed(task, approval);
      // A held task is where it was sent: its project's choice of machine is for those that haven't gone yet. Only the
      // owner moves it from there (`assertMayReassign`), which is then where they want it. Its project is still the
      // task's own, which anybody can change and the owner then has to approve.
      if (inCloud && !owner && approval.place !== null && repos.holds.get(task.id))
        next.place = placeText(task.projectId, approval.place.slice(approval.place.indexOf("\n") + 1));
      const changed =
        approval.content !== next.content ||
        approval.place !== next.place ||
        rewritten.has(task.id) ||
        (replanned.includes(task.id) && !echoes.has(task.id));
      if (approval.drifted ? started : !changed) {
        if (approval.begun !== task.approval.begun) repos.tasks.setApproval(task.id, approval);
        continue;
      }
      if (approval.drifted || (!owner && !started)) {
        repos.tasks.setApproval(task.id, null);
        // A machine's own log would reach the board as news of its own, which says it already.
        if (inCloud) fx.log(task.id, currentRequester()?.name ?? "board", "approval_cancelled");
        else {
          repos.workingCopies.setState(overruledKey(task.id), overruled(approval, next.content!));
          fx.task(task.id);
        }
        tell(task.id);
      } else if (owner) repos.tasks.setApproval(task.id, next);
      else {
        repos.tasks.setApproval(task.id, { ...approval, drifted: true });
        tell(task.id);
      }
    }
    echoes.clear();
    rewritten.clear();
    behind.clear();
    sentHere.clear();
  };

  const on = (): boolean => repos.gated();
  core.beforeCommit((marks, fx) => {
    if (on()) review(marks, fx);
  });
  core.afterCommit(() => {
    const machines = [...queued];
    queued.clear();
    for (const id of machines) deps.onQueued?.(id);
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
      repos.tasks.setApproval(task.id, sealed(task, { how, by, at, ...UNREAD }));
      fx.log(task.id, how === "start" ? "user" : (by?.name ?? "user"), "approved", { how });
      tell(task.id);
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
      return { origin, approval: { how: "own", by, at, ...UNREAD } };
    },

    approve(taskId, seen) {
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
      if (isUncovered(task)) {
        assertSeen(task, seen);
        record(task, by.kind === "owner" ? "start" : "spoken");
      }
      return deps.detail(taskId);
    },

    start(taskId, { seen, machineId }) {
      if (!on()) return;
      const task = taskOf(taskId);
      if (inCloud && isOwner()) {
        // A follow-up on a finished task is a start as well. An epic, a manual task and an archived one have nothing
        // to approve, and no machine takes them.
        if (task.kind === "epic" || task.manual || task.archivedAt !== null || !isUncovered(task)) return;
        assertSeen(task, seen);
        record(task, "start");
        return;
      }
      service.assertApproved(taskId);
      if (machineId === undefined) throw ownersOnly(`starts a thread on ${taskLabel(task)}`);
      // Not asked of the status: anyone can finish a task, or mark it manual, and nobody read it for that.
      if (!isGated(task)) throw ownersOnly(`hands ${taskLabel(task)} over as it is`);
      const chosen = machineFor(repos, task);
      // On Any machine, the board's own pick at the start is what the owner approved: no machine is anyone else's to name.
      if (chosen === ANY_MACHINE || machineId !== chosen) {
        throw ownersOnly(`chooses the machine ${taskLabel(task)} runs on`);
      }
    },

    assertMayReassign(taskId) {
      if (!inCloud || isOwner()) return;
      throw ownersOnly(`moves ${taskLabel(taskOf(taskId))} to another machine`);
    },

    assertApproved(taskId) {
      if (!on()) return;
      const task = taskOf(taskId);
      if (task.kind !== "epic" && isUncovered(task)) throw refusal(task);
    },

    toMachine(taskId) {
      if (!inCloud) return undefined;
      const task = repos.tasks.getAny(taskId);
      if (!task?.approval) return null;
      const { at, drifted, begun } = task.approval;
      return { content: contentOf(repos, task), at, drifted, begun };
    },

    fromBoard(taskId, approval, { handedOver } = { handedOver: false }) {
      if (deps.role !== "runner") return;
      core.write((fx) => {
        const task = repos.tasks.getAny(taskId);
        if (!task) return;
        sentHere.add(taskId);
        const content = contentOf(repos, task);
        if (handedOver) repos.workingCopies.deleteState(overruledKey(taskId));
        // Said before the board heard of the change made here, which is the one that takes it back.
        const stale =
          approval !== null && repos.workingCopies.state(overruledKey(taskId)) === overruled(approval, content);
        if (!approval) repos.tasks.setApproval(taskId, null);
        else if (approval.content === content && !stale) {
          // The same yes as before leaves the task as changed as it was here; only a new one covers what it says now.
          const same = !handedOver && task.approval?.at === approval.at ? task.approval : null;
          repos.tasks.setApproval(taskId, {
            how: "start",
            by: null,
            at: approval.at,
            content,
            place: placeOf(task),
            drifted: approval.drifted || (same?.drifted ?? false),
            // Whether an agent started here is this machine's to say, once it has the task.
            begun: same ? same.begun : approval.begun,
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
      const approval = inCloud ? repos.tasks.getAny(taskId)?.approval : null;
      if (approval && entry.begun !== undefined) {
        // Under this yes, not one before it that the machine still goes by.
        repos.tasks.setApproval(taskId, { ...approval, begun: entry.begun === approval.at });
      }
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
