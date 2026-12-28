import { createHash, randomUUID } from "node:crypto";
import {
  isPickedByBoard,
  awaitsGo,
  chosenRunOn,
  howToStop,
  isGated,
  notStartedYet,
  passedOnBy,
  RUN_HERE,
  taskLabel,
  trustRank,
  withMachineReplaced,
  type ApprovalHow,
  type ApprovalTrust,
  type CallerTrust,
  type Requester,
  type CameFrom,
  type NotifyInput,
  type TaskDetail,
  type TaskOrigin,
  type ServerRole,
} from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";
import type { StoredApproval, TaskRecord } from "../db/repos/tasks.ts";
import { AppError } from "../errors.ts";
import type { Core, Effects, WriteMarks } from "./core.ts";
import { actsAsOwner, currentRequester, isOwner } from "./requester.ts";

// The approval gate of a board in the cloud (docs/features/cortex.md#approval, ADR 0030). Agents and the connector may
// make any task and flag it for Sail; nothing starts on it until the owner has said yes, which is recorded here with the
// credential it came with.

const fingerprint = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

/**
 * The branch chosen for the task's work, for it alone or for its epic, as part of what is approved; none when it goes
 * where its project says, which the owner alone sets. Which of the two is part of it: into its epic's branch Sail merges
 * it by itself, into its own only once it is flagged for auto-merge.
 */
const branchPart = (repos: Repos, task: TaskRecord): string[] => {
  if (task.targetBranch) return [`branch ${task.targetBranch}`];
  const epic = task.parentId ? repos.tasks.getAny(task.parentId) : null;
  return epic?.delivery === "integration" && epic.integrationBranch ? [`epic branch ${epic.integrationBranch}`] : [];
};

/**
 * What the owner reads before saying yes, as one fingerprint: the title, the description, the plan without its progress,
 * and the branch chosen for its work.
 */
export const contentOf = (repos: Repos, task: TaskRecord): string => contentWith(repos, task, branchPart(repos, task));

function contentWith(repos: Repos, task: TaskRecord, branch: readonly string[]): string {
  const steps = repos.plans.stepsFor([task.id]);
  const phases = repos.plans
    .phasesFor([task.id])
    .map((phase) => [phase.title, steps.filter((s) => s.phaseId === phase.id).map((s) => s.title)]);
  return fingerprint([task.title, task.description ?? "", task.planContext ?? "", phases, ...branch]);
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
 * The choice of machine the task follows, by the same rule as its start (chosenRunOn); empty for none. Any machine is a
 * choice (`any`), and so is a list: the machine the board picks when the task goes is no change of it (ADRs 0039, 0054).
 * A machine that was removed is none, so a change of what the task follows instead is a change.
 */
const machineFor = (repos: Repos, task: TaskRecord): string =>
  followed(repos, task.runOn, epicMachine(repos, task), repos.projects.get(task.projectId)?.runOn);

/** The first of a task's, its epic's and its project's choices that counts; empty for none. */
const followed = (repos: Repos, own: string | null, epic: string | null, project: string | null | undefined): string =>
  chosenRunOn(own, project, (id) => repos.fleet.get(id) !== null, epic)?.runOn ?? "";

const placeText = (projectId: string, machine: string): string => `${projectId}\n${machine}`;

/** Where the task goes when it starts: its project, and its machine. */
const placeOn = (repos: Repos, task: TaskRecord): string => placeText(task.projectId, machineFor(repos, task));

/**
 * The owner gave a project another default machine than `before`, inside the write that did: what they approved for the
 * old one is approved for the new one. The finished and started tasks too, which the change doesn't mark: else the
 * next thing an agent does to one would pass for a change of machine.
 */
export function approveDefaultMachine(repos: Repos, projectId: string, before: string | null): void {
  const old = placeText(projectId, followed(repos, null, null, before));
  for (const task of repos.tasks.list({ projectId, includeArchived: true })) {
    if (followed(repos, task.runOn, epicMachine(repos, task), null) !== "" || task.approval?.place !== old) continue;
    repos.tasks.setApproval(task.id, { ...task.approval, place: placeOn(repos, task) });
  }
}

/**
 * The owner gave an epic another machine than `before`, inside the write that did: what they approved of its tasks that
 * follow it, for the machine they went to before, is approved for the new one, as for a project's (approveDefaultMachine).
 */
export function approveEpicMachine(repos: Repos, epicId: string, before: string | null): void {
  for (const task of repos.tasks.childrenOf([epicId])) {
    if (followed(repos, task.runOn, null, null) !== "" || !task.approval) continue;
    const old = placeText(task.projectId, followed(repos, null, before, repos.projects.get(task.projectId)?.runOn));
    if (task.approval.place !== old) continue;
    repos.tasks.setApproval(task.id, { ...task.approval, place: placeOn(repos, task) });
  }
}

/**
 * The owner put the install of the machine `gone` in the place of `kept`, inside the write that did: tasks approved for
 * it, or for a list with it on, are approved for that one. Only where that is what the task's place now says: a choice
 * changed since the approval still needs one.
 */
export function approveMachineReplaced(repos: Repos, gone: string, kept: string): void {
  for (const task of repos.tasks.list({ includeArchived: true })) {
    if (!task.approval?.place) continue;
    const [projectId = "", machine = ""] = task.approval.place.split("\n");
    const place = placeText(projectId, withMachineReplaced(machine, gone, kept));
    if (place === task.approval.place || place !== placeOn(repos, task)) continue;
    repos.tasks.setApproval(task.id, { ...task.approval, place });
  }
}

/**
 * Runs `change`, which removes a machine or takes one up, inside its write. A task set to that machine follows another
 * choice from then on, which nobody made for it: what was approved for where it went is approved for where it goes now.
 */
export function approveThroughMachines<T>(repos: Repos, change: () => T): T {
  if (!repos.inCloud) return change();
  // The Trash too, for a task put back.
  const before = [...repos.tasks.list({ includeArchived: true }), ...repos.tasks.trashed()].filter(
    (task) => task.approval?.place && task.approval.place === placeOn(repos, task),
  );
  const result = change();
  for (const task of before) {
    const place = placeOn(repos, task);
    if (place !== task.approval!.place) repos.tasks.setApproval(task.id, { ...task.approval!, place });
  }
  return result;
}

/**
 * Whether the owner's yes covers nothing a start would use: there is none, or the task was moved out of Planned and
 * rewritten with no agent ever started on what was approved. Having been on a machine doesn't count: it can wait there.
 */
export const isUncovered = ({ approval }: TaskRecord): boolean => !approval || (approval.drifted && !approval.begun);

/** Whether nothing may start on the task yet: the owner hasn't approved it, or hasn't given a Trusted machine's the go. */
const isHeldBack = (task: TaskRecord): boolean => isUncovered(task) || awaitsGo(task.approval);

/**
 * `TaskGate.version`: what a yes to the task would approve now. The steps' notes are in it too. They are where progress
 * is written, so a change to them cancels no approval, but nobody should say yes to notes they haven't seen. Auto-merge
 * too, as who says yes is told whether its pull request may merge without them; an epic's branch, where it merges with no
 * flag, is in `branchPart`. So is whether they get to pick from a mockup before it is built.
 */
export function versionOf(
  repos: Repos,
  task: TaskRecord,
  phases: ReadonlyArray<{ title: string; steps: ReadonlyArray<{ title: string; notes: string | null }> }>,
): string | null {
  // A Trusted machine's task has one too: the owner's move into Planned sends it back, as their go.
  if (!isHeldBack(task)) return null;
  const plan = phases.map((phase) => [phase.title, phase.steps.map((s) => [s.title, s.notes ?? ""])]);
  const text = [
    task.title,
    task.description ?? "",
    task.planContext ?? "",
    plan,
    task.projectId,
    ...branchPart(repos, task),
    ...(task.autoMerge === true ? ["auto-merge"] : []),
    ...(task.mockupFirst ? ["mockup first"] : []),
  ];
  // Apart, so that picking a machine while reading a task doesn't take over a text changed meanwhile (approvingFrom).
  return `${fingerprint(text).slice(0, TEXT_LENGTH)}.${fingerprint(machineFor(repos, task)).slice(0, MACHINE_LENGTH)}`;
}
/** Long enough that nobody writes another text with the same one, short enough for an agent to copy. */
const TEXT_LENGTH = 16;
/** Nobody picks a machine's id, so this only has to tell the owner's few apart. */
const MACHINE_LENGTH = 6;

/** A yes just given: what it is for is filled in as it is written. */
const UNREAD = { content: null, place: null, drifted: false, begun: false } as const;
const UNTRUSTED = { trust: null } as const;
/** How many tasks the notification of a yes passed on names by title. */
const TITLES_TOLD = 3;

/** Who passes on a yes from a machine: the agent's name as its app gives it, and the actor the Logbook has it as. */
export interface YesPassedOn {
  agent: string | null;
  actor: string;
}

/** What became of the yes to one of several tasks. `given` is false for one that was approved already. */
export type YesAnswer = { ref: string; task: TaskDetail; given: boolean } | { ref: string; refused: AppError };

export interface ApprovalsService {
  /** Whether this server has the gate: a cloud board, and a machine of one. */
  on(): boolean;
  /** What a task made now gets: where it came from, and an approval when the owner makes it themselves. */
  forNew(made: { imports: string | null; cameFrom: CameFrom | undefined }): Pick<TaskRecord, "origin" | "approval">;
  /**
   * Records the owner's yes on a task: from the board, signed in, or passed on by the connector, or by an agent on a
   * machine they let pass it on (ADR 0056), as the machine's credential is now. Refused for every other credential, since
   * an agent could otherwise approve what it wrote itself. `seen` is the `gate.version` they were shown: a task that has
   * changed since throws CONFLICT. It is a Trusted machine's task's go as well.
   */
  approve(taskId: string, seen: string, passedOn?: YesPassedOn): TaskDetail;
  /**
   * The same for several tasks, by their references, each with the version its yes was for: one that is refused leaves the
   * others approved. Throws only when the caller may approve nothing. The owner is told once of all an agent on a machine
   * passed on.
   */
  approveAll(yeses: ReadonlyArray<{ task: string; version: string }>, passedOn?: YesPassedOn): YesAnswer[];
  /**
   * Asked before anything starts on a task. The owner's own start approves what they were looking at (`seen`, as for
   * `approve`). Anyone else may only send a task the owner approved to the machine it is set to run on (`machineId`):
   * a thread's first message is written by whoever starts it, so nobody else starts one.
   */
  start(taskId: string, opts: { seen?: string | undefined; machineId?: string }): void;
  /** Throws NEEDS_APPROVAL on a cloud board for anyone but the owner, who alone moves a held task to another machine. */
  assertMayReassign(taskId: string): void;
  /**
   * Throws NEEDS_APPROVAL on a cloud board for anyone but the owner, who alone picks a machine for a started task that has
   * none: unlike `start`, also when it is the machine the task's project or epic runs on.
   */
  assertMayPlace(taskId: string): void;
  /**
   * Throws NEEDS_APPROVAL for a task the owner hasn't approved, or a Trusted machine's they haven't given the go,
   * whatever its status. Changes nothing.
   */
  assertApproved(taskId: string): void;
  /**
   * What an approval of the task covers as it is now (`contentOf`, its project and its target branch), on any board: a start built from the
   * task compares it before it is sent, so one built before a change goes nowhere, approved again or not. Throws
   * NOT_FOUND.
   */
  contentNow(taskId: string): string;
  /**
   * The owner, signed in, turned Sail on for the task or moved it to Planned, inside the write that did, having seen
   * `seen`: that approves it (ADR 0046), and gives a Trusted machine's task its go. Nothing happens for anyone else, for a task that is approved, or for one that
   * changed since they saw it, which keeps waiting. Returns whether it approved.
   */
  ownerFlagged(taskId: string, how: "sail" | "planned", seen: string | undefined): boolean;
  /**
   * A machine's credential is now trusted only as far as `level` (`ask` once it is revoked): the approvals its trust
   * gave beyond that are cancelled on the tasks nothing has started on. Raising it approves nothing.
   */
  trustWithdrawn(deviceId: string, level: CallerTrust, why: "lowered" | "revoked"): void;
  /**
   * Cancels every approval a machine's trust gave beyond what its credential is trusted with now. Idempotent, so a sweep
   * that failed half-way, or a board that was archived when the level went down, is put right by the next one: after a
   * change of trust, and when the board opens.
   */
  recheckTrust(): void;
  /**
   * The name of the Trusted machine the running code acts for, at the level it has now (ADR 0046): the owner alone moves
   * its agents' tasks to Planned. Null for anyone else. The level is the one approval uses too (M40, R10).
   */
  trustedCaller(): string | null;
  /**
   * Fills in what was approved for tasks from before the gate, and the epic's branch for those approved before it was
   * part of that: at start, and after a restore.
   */
  seal(): void;
  /** After a restore: only the owner's keeps the approvals the backup has, and a machine's trust only as it is now. */
  restored(): void;
}

export function createApprovalsService(
  core: Core,
  deps: {
    role: ServerRole;
    detail: (taskId: string) => TaskDetail;
    /** A machine credential's trust as it is now; null once it is gone (devices.trustOf). */
    trustNow?: (deviceId: string) => CallerTrust | null;
    /** The number of the last lowering of any machine's trust (devices.lastLowering). */
    lastLowering?: () => number;
    /** The lowest level a machine's credential was lowered to after the lowering numbered `seq`; null when it wasn't. */
    lowestAfter?: (deviceId: string, seq: number) => CallerTrust | null;
    /** Whether a machine credential's agents may pass on the owner's yes, as it is now (devices.passesOnYes). */
    passesOnYes?: (deviceId: string) => boolean;
    /** The id of the task a reference names; throws NOT_FOUND. */
    resolveId: (ref: string) => string;
    notify?: (input: NotifyInput) => void;
  },
): ApprovalsService {
  const { repos } = core;
  const inCloud = deps.role === "cortex";
  /** A machine decides neither the project nor where a task runs, and names projects by ids of its own. */
  const placeOf = (task: TaskRecord): string | null => (inCloud ? placeOn(repos, task) : null);

  const sealed = (task: TaskRecord, approval: StoredApproval): StoredApproval => ({
    ...approval,
    content: contentOf(repos, task),
    place: placeOf(task),
    drifted: false,
  });

  const refusal = (task: TaskRecord): AppError =>
    new AppError(
      "NEEDS_APPROVAL",
      `${taskLabel(task)} needs approval: nothing starts on it until the user has read it and approved it, by turning ` +
        "Sail on for it, moving it to Planned or starting it on the board, or by saying yes to an agent that has " +
        "approve_task, which records it. Don't start it another way.",
    );

  const waitsForGo = (task: TaskRecord): AppError =>
    new AppError(
      "NEEDS_APPROVAL",
      `${taskLabel(task)} came from ${task.approval?.by?.name ?? "a machine"}, whose tasks go to Backlog: nothing starts ` +
        "on it until the user moves it to Planned or starts it, on the board, or their yes to it is recorded with " +
        "approve_task, where you have that tool. Don't start it another way.",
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
    const asOwner = actsAsOwner();
    for (const task of repos.tasks.getMany(tasks)) {
      if (!task.approval) continue;
      // The machine whose trust approved a task may go on writing it: what it writes is what the trust was for.
      const owner = asOwner || byItsTrustedMachine(task.approval, currentRequester());
      const started = !notStartedYet(task.status);
      // Agents start on machines only, and only there can one be told from a task somebody moved. On Cortex the machine
      // keeps no copy and passes its agents' calls on as itself (ADR 0042): the one the task runs on vouches for its own
      // agent, nobody else's credential does. One that was rewritten first has nothing approved to start on.
      const by = currentRequester();
      const fromItsMachine =
        !inCloud || (by?.kind === "runner" && by.id !== null && by.id === repos.holds.get(task.id)?.machineId);
      const begins = fromItsMachine && !task.approval.drifted && workedOn.includes(task.id);
      const approval = { ...task.approval, begun: started && (task.approval.begun || begins) };
      if (task.kind === "epic") continue;
      const next = sealed(task, approval);
      // A held task is where it was sent: its project's choice of machine is for those that haven't gone yet. Only the
      // owner moves it from there (`assertMayReassign`), which is then where they want it. Its project is still the
      // task's own, which anybody can change and the owner then has to approve.
      if (inCloud && !owner && approval.place !== null && repos.holds.get(task.id))
        next.place = placeText(task.projectId, approval.place.slice(approval.place.indexOf("\n") + 1));
      const changed = approval.content !== next.content || approval.place !== next.place || replanned.includes(task.id);
      if (approval.drifted ? started : !changed) {
        if (approval.begun !== task.approval.begun) repos.tasks.setApproval(task.id, approval);
        continue;
      }
      if (approval.drifted || (!owner && !started)) {
        repos.tasks.setApproval(task.id, null);
        if (inCloud) fx.log(task.id, currentRequester()?.name ?? "board", "approval_cancelled");
        else fx.task(task.id);
      } else if (owner) repos.tasks.setApproval(task.id, next);
      else repos.tasks.setApproval(task.id, { ...approval, drifted: true });
    }
  };

  /** A trusted machine's yes to what its own agents make: the level and the credential it is on, or null. */
  const trustOf = (by: Requester | null): ApprovalTrust | null => {
    if (by?.kind !== "runner" || by.id === null || !by.trust) return null;
    const { deviceId } = by.trust;
    // Read again at the write: a call let in before the owner lowered the level is held to the level now (M40).
    const live = deviceId === null || !deps.trustNow ? by.trust.level : (deps.trustNow(deviceId) ?? "ask");
    const level = trustRank(live) < trustRank(by.trust.level) ? live : by.trust.level;
    if (level !== "trusted" && level !== "full") return null;
    // Which lowerings it came after, by number: a clock can tie or go back (R5).
    const after = deviceId === null ? undefined : deps.lastLowering?.();
    return { machineId: by.id, deviceId, level, ...(after === undefined ? {} : { after }) };
  };

  /**
   * Whether `by` is the machine whose trust approved the task, with the same credential and as trusted still: a
   * lowered level, or a new credential, is somebody else.
   */
  const byItsTrustedMachine = (approval: StoredApproval, by: Requester | null): boolean => {
    if (approval.how !== "trusted" || !approval.trust) return false;
    const now = trustOf(by);
    return (
      now !== null &&
      now.machineId === approval.trust.machineId &&
      now.deviceId === approval.trust.deviceId &&
      trustRank(now.level) >= trustRank(approval.trust.level)
    );
  };

  /**
   * Cancels the approvals a machine's trust gave on unstarted tasks where `levelNow` says that trust is lower now; null
   * leaves one be.
   */
  const withdraw = (
    levelNow: (trust: ApprovalTrust) => CallerTrust | null,
    why: (trust: ApprovalTrust) => "lowered" | "revoked",
  ): void => {
    if (!inCloud) return;
    // The Trash too: putting a task back is no approval (R4).
    const tasks = [...repos.tasks.list({ includeArchived: true }), ...repos.tasks.trashed()];
    const gone = tasks.flatMap((task) => {
      const trust = task.approval?.how === "trusted" ? task.approval.trust : null;
      if (!trust || !notStartedYet(task.status) || repos.holds.get(task.id)) return [];
      const now = levelNow(trust);
      return now !== null && trustRank(trust.level) > trustRank(now) ? [{ task, trust }] : [];
    });
    if (gone.length === 0) return;
    core.write((fx) => {
      for (const { task, trust } of gone) {
        repos.tasks.setApproval(task.id, null);
        fx.log(task.id, "user", "approval_cancelled", { reason: why(trust) === "revoked" ? "revoked" : "trust" });
      }
    });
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

  const record = (task: TaskRecord, how: ApprovalHow, passedOn?: YesPassedOn): void =>
    core.write((fx) => {
      const by = currentRequester();
      const at = core.now().toISOString();
      const agent = how === "passed_on" && passedOn?.agent ? { agent: passedOn.agent } : {};
      repos.tasks.setApproval(task.id, sealed(task, { how, by, at, ...agent, ...UNTRUSTED, ...UNREAD }));
      if (how === "passed_on") {
        const machine = by?.name ?? null;
        fx.log(task.id, passedOn?.actor ?? machine ?? "agent", "approved", { how, ...agent, machine });
      } else fx.log(task.id, how === "spoken" ? (by?.name ?? "user") : "user", "approved", { how });
    });

  /** How a yes that `by` gives or passes on is recorded; null for a caller who may do neither. */
  const yesOf = (by: Requester | null): ApprovalHow | null => {
    if (by?.kind === "owner") return "start";
    if (by?.kind === "connector") return "spoken";
    // Asked of the credential at each call, never of what the machine was told (ADR 0056).
    const deviceId = by?.kind === "runner" ? by.trust?.deviceId : null;
    return deviceId && deps.passesOnYes?.(deviceId) ? "passed_on" : null;
  };

  const assertTakesYes = (): ApprovalHow => {
    if (!inCloud) throw new AppError("VALIDATION", "Only a board in the cloud has tasks to approve");
    const by = currentRequester();
    const how = yesOf(by);
    if (how) return how;
    throw new AppError(
      "NEEDS_APPROVAL",
      by?.kind === "runner"
        ? `Agents on ${by.name ?? "this machine"} can't pass on the user's yes: they haven't switched that on for it. ` +
            'Ask them to approve it themselves: a planned task flagged for Sail waits in the list "Start these tasks?", at ' +
            "the top of Needs attention on the board"
        : "Only the user approves a task: signed in on the board, through their connector, or through an agent on a machine they let pass on their yes. Ask them to",
    );
  };

  /** Records a yes to one task, and whether it gave one: said again, it stays as first recorded. */
  const giveYes = (task: TaskRecord, seen: string, how: ApprovalHow, passedOn?: YesPassedOn): boolean => {
    if (!isGated(task)) {
      const why =
        task.kind === "epic"
          ? "is an epic: approve its tasks"
          : task.manual
            ? "is a manual task, which nothing starts"
            : "is finished or archived";
      throw new AppError("VALIDATION", `${taskLabel(task)} ${why}`);
    }
    // A Trusted machine's task counts as approved, and the yes is the go it waits for.
    if (!isHeldBack(task)) return false;
    assertSeen(task, seen);
    record(task, how, passedOn);
    return true;
  };

  /**
   * Tells the owner what was approved in their name, and how to stop it. One task's opens the task. Several have a window
   * of their own, which lists every one with how to stop it as it is by then; the text names the first few by title.
   */
  const tellOfYes = (tasks: readonly TaskDetail[], passedOn: YesPassedOn | undefined): void => {
    const [first] = tasks;
    if (!first) return;
    const who = passedOnBy(passedOn?.agent, currentRequester()?.name);
    const names = tasks.map((task, i) => (i < TITLES_TOLD ? `${taskLabel(task)} ${task.title}` : taskLabel(task)));
    const one = tasks.length === 1;
    const stop = one ? howToStop(first) : "open this for how to stop each of them";
    deps.notify?.({
      kind: "yes_passed_on",
      taskId: one ? first.id : null,
      ...(one ? {} : { tasks: tasks.map((task) => ({ id: task.id, label: taskLabel(task), title: task.title })) }),
      title: `${one ? taskLabel(first) : `${tasks.length} tasks`} approved with your yes`,
      // The bell cuts a long body short, so the names come last.
      body: `Passed on by ${who}. ${stop ? `If you didn't say so, ${stop}. ` : ""}${names.join(", ")}`,
      dedupeKey: `yes_passed_on:${randomUUID()}`,
    });
  };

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
      if (cameFrom || origin.kind === "import") return { origin, approval: null };
      const at = core.now().toISOString();
      // What was approved is filled in before the write commits, once the plan is there.
      if (actsAsOwner()) return { origin, approval: { how: "own", by, at, ...UNTRUSTED, ...UNREAD } };
      const trust = trustOf(by);
      if (!trust) return { origin, approval: null };
      return { origin, approval: { how: "trusted", by, at, trust, ...UNREAD } };
    },

    approve(taskId, seen, passedOn) {
      const [answer] = service.approveAll([{ task: taskId, version: seen }], passedOn);
      if ("refused" in answer!) throw answer.refused;
      return answer!.task;
    },

    approveAll(yeses, passedOn) {
      const how = assertTakesYes();
      // One write, so what was approved and what the owner is told of it go together.
      return core.write(() => {
        const answers = yeses.map(({ task: ref, version }): YesAnswer => {
          try {
            const task = taskOf(deps.resolveId(ref));
            const given = giveYes(task, version, how, passedOn);
            return { ref, task: deps.detail(task.id), given };
          } catch (error) {
            // Thrown before anything of it was written.
            if (error instanceof AppError) return { ref, refused: error };
            throw error;
          }
        });
        if (how === "passed_on") {
          tellOfYes(
            answers.flatMap((answer) => ("task" in answer && answer.given ? [answer.task] : [])),
            passedOn,
          );
        }
        return answers;
      });
    },

    start(taskId, { seen, machineId }) {
      if (!on()) return;
      const task = taskOf(taskId);
      if (inCloud && isOwner()) {
        // A follow-up on a finished task is a start as well. An epic, a manual task and an archived one have nothing
        // to approve, and no machine takes them.
        if (task.kind === "epic" || task.manual || task.archivedAt !== null || !isHeldBack(task)) return;
        assertSeen(task, seen);
        record(task, "start");
        return;
      }
      service.assertApproved(taskId);
      if (machineId === undefined) throw ownersOnly(`starts a thread on ${taskLabel(task)}`);
      // Not asked of the status: anyone can finish a task, or mark it manual, and nobody read it for that.
      if (!isGated(task)) throw ownersOnly(`hands ${taskLabel(task)} over as it is`);
      const chosen = machineFor(repos, task);
      // On Any machine or a list, the board's own pick at the start is what the owner approved: no machine is anyone
      // else's to name.
      if (isPickedByBoard(chosen) || machineId !== chosen) {
        throw ownersOnly(`chooses the machine ${taskLabel(task)} runs on`);
      }
    },

    assertMayReassign(taskId) {
      if (!inCloud || isOwner()) return;
      throw ownersOnly(`moves ${taskLabel(taskOf(taskId))} to another machine`);
    },

    assertMayPlace(taskId) {
      if (!inCloud || isOwner()) return;
      throw ownersOnly(`chooses the machine ${taskLabel(taskOf(taskId))} runs on`);
    },

    contentNow(taskId) {
      const task = taskOf(taskId);
      // The project's default is the owner's to change, which cancels no approval; a start built before it still goes nowhere.
      const chosen = branchPart(repos, task).length > 0;
      const branch = chosen ? "" : (repos.projects.get(task.projectId)?.targetBranch ?? "");
      return `${contentOf(repos, task)}.${task.projectId}.${branch}`;
    },

    assertApproved(taskId) {
      if (!on()) return;
      const task = taskOf(taskId);
      if (task.kind === "epic") return;
      if (isUncovered(task)) throw refusal(task);
      if (awaitsGo(task.approval)) throw waitsForGo(task);
    },

    ownerFlagged(taskId, how, seen) {
      if (!inCloud || !on() || !isOwner() || seen === undefined) return false;
      const task = taskOf(taskId);
      // A Trusted machine's task gets its go from the move into Planned, or Sail turned on once it is there or past it:
      // an agent may have taken it on to Review itself, where Sail merges nothing without the go.
      const go = awaitsGo(task.approval) && (how === "planned" || task.status !== "backlog");
      if (!isGated(task) || !(isUncovered(task) || go)) return false;
      if (seen !== deps.detail(task.id).gate?.version) return false;
      record(task, how);
      return true;
    },

    trustWithdrawn(deviceId, level, why) {
      withdraw(
        (trust) => (trust.deviceId === deviceId ? level : null),
        () => why,
      );
    },

    trustedCaller() {
      const by = currentRequester();
      return trustOf(by)?.level === "trusted" ? (by?.name ?? "This machine") : null;
    },

    recheckTrust() {
      const { trustNow } = deps;
      if (!trustNow) return;
      // The lowest it has been since the approval: a level raised again approves nothing after the fact (ADR 0046).
      // An approval that recorded no lowering counts every one there has been.
      const lowest = (deviceId: string, after: number): CallerTrust => {
        const now = trustNow(deviceId) ?? "ask";
        const since = deps.lowestAfter?.(deviceId, after) ?? null;
        return since !== null && trustRank(since) < trustRank(now) ? since : now;
      };
      withdraw(
        (trust) => (trust.deviceId === null ? null : lowest(trust.deviceId, trust.after ?? 0)),
        (trust) => (trust.deviceId !== null && trustNow(trust.deviceId) === null ? "revoked" : "lowered"),
      );
    },

    seal() {
      // Approved in an epic with a branch of its own by a version that didn't count the branch. One put in such an epic
      // since loses its approval in the write that does it, or is marked as drifted, so nothing else reads like this.
      const branchless = (task: TaskRecord): boolean =>
        !task.targetBranch &&
        task.approval?.drifted === false &&
        branchPart(repos, task).length > 0 &&
        task.approval.content === contentWith(repos, task, []);
      // A machine's too: the tasks it held when it was updated.
      const tasks = [...repos.tasks.unsealed(), ...repos.tasks.approvedInEpics().filter(branchless)];
      // Approved for a machine removed since, by a version that went on comparing its id.
      const onRemoved = inCloud
        ? repos.tasks.list({ includeArchived: true }).filter((task) => {
            const stored = task.runOn ?? epicMachine(repos, task) ?? repos.projects.get(task.projectId)?.runOn ?? "";
            return task.approval?.place === placeText(task.projectId, stored) && stored !== machineFor(repos, task);
          })
        : [];
      if (tasks.length === 0 && onRemoved.length === 0) return;
      core.write(() => {
        for (const task of onRemoved) {
          repos.tasks.setApproval(task.id, { ...task.approval!, place: placeOn(repos, task) });
        }
        for (const task of tasks) repos.tasks.setApproval(task.id, sealed(task, task.approval!));
      });
    },

    restored() {
      if (!inCloud) return;
      if (!isOwner()) core.write(() => repos.tasks.clearApprovals());
      service.seal();
      // The backup's approvals by a machine's trust hold only as far as that trust does now, and has since (R1).
      service.recheckTrust();
    },
  };
  service.seal();
  return service;
}
