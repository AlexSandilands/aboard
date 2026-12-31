import {
  isPickedByBoard,
  SAIL_ACTIVE_STATUSES,
  RUN_HERE,
  type TaskCodeState,
  agentAtWorkOn,
  codeMachineOf,
  goesAtPick,
  handsOverAtLaunch,
  machineT3Unavailable,
  movesForCode,
  taskLabel,
  type MachinePick,
  type PlannedPick,
  type PlannedPicks,
  type MoveCheck,
  type T3LaunchOptions,
  type TaskDetail,
  type TaskSummary,
  needsUpdateForTarget,
  isNamedTarget,
  taskTarget,
} from "@repo/contracts";
import { defaultBranchOf } from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { codeStateRefusal, taskCodeState } from "../../integrations/git/codeState.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import type { Services } from "../../services/types.ts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import type { FleetSync } from "./sync.ts";

// Hand-over at launch (ADR 0020, docs/features/fleet.md#choosing-the-machine): a session started from the
// hand-off window, or a custom hand-off, on a task set to run on a machine hands the task there first, then starts
// through the routes a held task's sessions take; Sail's Start planned does the same through startOn.ts. A started
// one stays where it started, unless a session that writes code is started on it on another machine: then the task
// moves there first, once the machine with its code has pushed everything and nothing works on it there
// (`moveCheck`), since machines share only what is pushed. Picking a machine in the task's panel only saves where it
// runs (`choose`, ADR 0029).

/** What starts: a thread in the machine's T3 Code, or a CLI session in a detached tmux session there. */
export type LaunchKind = "t3" | "session";

/** A machine, or null for this board. */
type Where = { id: string; name: string } | null;

export interface LaunchHandOver {
  /**
   * The machine a session started on the task now would hand it to; null when it runs where it is, or here. `moveTo`
   * (a machine's id or `here`) is where the window's strip puts a session that writes code on a started task.
   */
  target(taskId: string, moveTo?: string | null): { id: string; name: string } | null;
  /** Where a session that writes code moves the task from and to; null when it isn't moved (`moveTo` is where it is). */
  move(taskId: string, moveTo: string | null | undefined): { from: Where; to: Where } | null;
  /**
   * The machine a task on Any machine would go to if it started now, with why, or why none can take it; null for a task
   * with a machine of its own, or one that isn't waiting to start.
   */
  pickNow(taskId: string): MachinePick | null;
  /** The same for every Planned task that has one, with the choice it follows. The machines are read once for them all. */
  picksNow(): PlannedPicks["picks"];
  /**
   * Why a session started on the task now has no machine to go to when it is on Any machine and none can take it
   * (`No machine can take #7 now: …`); null otherwise.
   */
  unpicked(taskId: string): string | null;
  /** Throws an AppError saying why when the target machine can't take the task for this kind of session. */
  check(taskId: string, kind: LaunchKind, moveTo?: string | null): void;
  /**
   * The machine a thread or session started on the task now would run on: `holder`, the machine holding it, else the
   * one it would be handed to. Throws an AppError saying why when that machine can't take it now (unreachable, its T3
   * Code not connected, its folder not set up), and null when the task would start on no machine.
   */
  startsOn(
    taskId: string,
    kind: LaunchKind,
    holder: { id: string; name: string } | null,
  ): { id: string; name: string } | null;
  /** Whether the task can move to `to` for a session that writes code, and why not. */
  moveCheck(taskId: string, to: string, kind: LaunchKind): Promise<MoveCheck>;
  /** The T3 launch dialog's options from the target machine's own T3 Code, before the task is handed over. */
  t3Options(
    taskId: string,
    choice?: Parameters<RemoteWork["t3Before"]>[1]["choice"],
    moveTo?: string | null,
  ): Promise<T3LaunchOptions>;
  /**
   * Runs `launch`, first handing the task to its target machine when it has one (after `check`, and `validate`, which
   * refuses what the launch would refuse whatever machine it ran on). A launch that fails once the task is there takes
   * it back, and the error says so. One launch at a time hands a task over. With `moveTo`, a started task moves there
   * first (`move`), after `moveCheck`: pulled back from the machine with its code, then handed to the new one.
   */
  around<T>(
    taskId: string,
    kind: LaunchKind,
    actor: string,
    launch: () => Promise<T>,
    validate?: () => void | Promise<void>,
    moveTo?: string | null,
  ): Promise<T>;
  /**
   * The task panel's pick (ADR 0029): saves the task's Run on and hands nothing over; the task goes to its machine
   * when work on it starts. With `place`, the pick was made for a task that started with no machine: it goes there now,
   * or keeps things as they were and says why it can't. `approving`: the task's version as the user saw it. Without it a
   * task that has started meanwhile is refused.
   */
  choose(
    taskId: string,
    runOn: string | null,
    actor: string,
    place?: { approving?: string | undefined },
  ): Promise<TaskDetail>;
}

export function createLaunchHandOver(deps: {
  services: () => Services;
  fleet: () => Pick<FleetIntegration, "machine" | "can" | "checkouts" | "request">;
  sync: () => Pick<FleetSync, "handOver" | "handingOver" | "release">;
  remote: () => Pick<RemoteWork, "t3Before">;
  /** Reads the board's checkout when the task's code is here. */
  runGit: RunGit;
  /** A cloud server's picks for tasks on Any machine, as things are now (picking.ts, fleet.md#any-machine). */
  picker?: () => (taskId: string) => MachinePick;
  log?: Logger;
}): LaunchHandOver {
  const log = deps.log ?? console;
  /** Tasks a launch or a pick is handing over: a second one meanwhile would race it for the same hold. */
  const launching = new Map<string, "launch" | "pick">();

  /** Throws while a launch, a pick, Sail's start or the hand-over of a task blocking it takes the task to a machine. */
  const assertFree = (taskId: string): void => {
    const going = launching.get(taskId) ?? (deps.sync().handingOver(taskId) ? "pick" : undefined);
    if (!going) return;
    const label = taskLabel(deps.services().tasks.summary(taskId));
    throw new AppError(
      "CONFLICT",
      going === "launch"
        ? `A session is already starting on ${label}; try again once it has`
        : `${label} is already being handed over; try again once it has been`,
    );
  };

  const move = (taskId: string, moveTo: string | null | undefined): { from: Where; to: Where } | null => {
    if (!moveTo) return null;
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    if (!movesForCode(task)) return null;
    const fromId = codeMachineOf(task);
    const toId = moveTo === RUN_HERE ? null : moveTo;
    if (fromId === toId) return null;
    const named = (id: string | null): Where => (id ? { id, name: s.fleet.get(id).name } : null);
    return { from: named(fromId), to: named(toId) };
  };

  /**
   * The pick for a task on Any machine that a session started now would hand over, with the latest word of each
   * machine; null for a task with a machine of its own, or none to hand over.
   */
  const pickNow = (taskId: string): MachinePick | null =>
    deps.picker ? (pickWith(deps.picker(), deps.services().tasks.summary(taskId))?.pick ?? null) : null;

  const pickWith = (pick: (taskId: string) => MachinePick, task: TaskSummary): PlannedPick | null => {
    if (!handsOverAtLaunch(task)) return null;
    const where = taskRunsOn(deps.services(), task.id);
    return where.any && where.chosen && !where.machineId ? { by: where.chosen, pick: pick(task.id) } : null;
  };

  const picksNow = (): PlannedPicks["picks"] => {
    if (!deps.picker) return {};
    const pick = deps.picker();
    const picks: PlannedPicks["picks"] = {};
    for (const task of deps.services().tasks.summaries({ status: "planned" })) {
      const picked = pickWith(pick, task);
      if (picked) picks[task.id] = picked;
    }
    return picks;
  };

  const unpickedOf = (taskId: string, picked: MachinePick | null): string | null =>
    picked && !picked.machineId
      ? `No machine can take ${taskLabel(deps.services().tasks.summary(taskId))} now: ${picked.reason}`
      : null;

  /** Throws when the task is on Any machine and no machine can take it now, saying why. */
  const assertPicked = (taskId: string, picked: MachinePick | null): void => {
    const why = unpickedOf(taskId, picked);
    if (why) throw new AppError("CONFLICT", why);
  };

  const target = (taskId: string, moveTo?: string | null): { id: string; name: string } | null => {
    const moving = move(taskId, moveTo);
    if (moving) return moving.to;
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    if (!handsOverAtLaunch(task)) return null;
    const where = taskRunsOn(s, taskId);
    if (!where.machineId) {
      const picked = pickNow(taskId);
      return picked?.machineId ? { id: picked.machineId, name: picked.name } : null;
    }
    return { id: where.machineId, name: where.machineName ?? s.fleet.get(where.machineId).name };
  };

  const check = (taskId: string, kind: LaunchKind, moveTo?: string | null): void => {
    if (!move(taskId, moveTo)) assertPicked(taskId, pickNow(taskId));
    const machine = target(taskId, moveTo);
    if (!machine) return;
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    checkMachine(task, machine, kind);
  };

  const liveMachine = (id: string) => deps.fleet().machine(id);

  /** Throws when the project's folder on `machine` is known not to be there. */
  const checkFolder = (task: TaskSummary, machine: { id: string; name: string }): void => {
    const fleet = deps.fleet();
    const project = deps.services().projects.get(task.projectId);
    // Only what the machine reported: one not heard from yet is left to refuse the hand-over itself.
    const checkout =
      project.workspaceRoot || project.repository
        ? fleet.checkouts(machine.id)?.find((c) => c.projectId === project.id)
        : undefined;
    const projects = "Settings › Projects";
    if (checkout?.state === "not-set-up") {
      throw new AppError(
        "CONFLICT",
        `${project.title} isn't set up on ${machine.name}: choose its folder there under ${projects}`,
      );
    }
    if (checkout?.state === "missing") {
      throw new AppError(
        "CONFLICT",
        `${project.title}'s folder on ${machine.name} is gone: choose it again under ${projects}`,
      );
    }
  };

  /**
   * Throws when `machine` can't take the task for this kind of session. `held`: it holds the task already, so nothing is
   * handed over and its folder is the one the task works in.
   */
  const checkMachine = (
    task: TaskSummary,
    machine: { id: string; name: string },
    kind: LaunchKind,
    held = false,
  ): void => {
    const fleet = deps.fleet();
    const live = liveMachine(machine.id);
    if (live?.connection !== "connected") {
      throw new AppError(
        "CONFLICT",
        held
          ? `${machine.name}, which holds ${taskLabel(task)}, can't be reached; try again once it's connected.`
          : `${machine.name} can't be reached, so ${taskLabel(task)} can't be handed to it for this session. Choose another machine, or try again once it's connected.`,
      );
    }
    if (!held) checkFolder(task, machine);
    const into = taskTarget(task);
    if (isNamedTarget(into) && fleet.can(machine.id, "targetBranch") === false) {
      throw new AppError("CONFLICT", needsUpdateForTarget(machine.name, into.branch));
    }
    if (kind === "t3") {
      if (!held && fleet.can(machine.id, "launchHandOver") === false) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't start a T3 Code thread for a task it doesn't hold yet; update it first`,
        );
      }
      const t3 = machineT3Unavailable(machine.name, live.t3);
      if (t3) throw new AppError("CONFLICT", t3);
    } else if (fleet.can(machine.id, "detachedSessions") === false) {
      // The machine starts the session by itself (detachedSessions.ts).
      throw new AppError(
        "CONFLICT",
        `${machine.name} runs a version that can't start a session by itself; update it first`,
      );
    }
  };

  /** What the task's code has that origin doesn't, read with git here. */
  const codeState = async (task: TaskSummary): Promise<TaskCodeState> => {
    const s = deps.services();
    const root = s.projects.get(task.projectId).workspaceRoot;
    const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
    const worktrees = s.sail.runsForTask(task.id, 200).flatMap((run) => (run.worktreePath ? [run.worktreePath] : []));
    return taskCodeState({ task, root, defaultBranch, runGit: deps.runGit, worktrees });
  };

  const moveCheck = async (taskId: string, to: string, kind: LaunchKind): Promise<MoveCheck> => {
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    const label = taskLabel(task);
    const here = (where: Where) => ({ machineId: where?.id ?? null, name: where?.name ?? "this machine" });
    const moving = move(taskId, to);
    const fromId = codeMachineOf(task);
    const from: Where = fromId ? { id: fromId, name: s.fleet.get(fromId).name } : null;
    if (!moving) return { from: here(from), to: here(from), branch: null, refusal: null };
    const result = (refusal: MoveCheck["refusal"], branch: string | null = null): MoveCheck => ({
      from: here(moving.from),
      to: here(moving.to),
      branch,
      refusal,
    });
    const on = moving.from ? `on ${moving.from.name}` : "on this machine";

    if (moving.to) {
      try {
        checkMachine(task, moving.to, kind);
      } catch (error) {
        return result({
          reason: "destination",
          headline: `${label} can't move to ${moving.to.name}.`,
          detail: messageOf(error),
        });
      }
    }
    const run = s.sail.runsForTask(taskId, 20).find((r) => !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status));
    if (run) {
      return result({
        reason: "live",
        headline: `A Sail run is ${run.status} for ${label} ${on}.`,
        detail: "Wait for it to finish, then start again.",
      });
    }
    // Only where the code is: a session left on a machine the task moved from earlier isn't its agent any more.
    const codeAt = moving.from ? s.fleet.get(moving.from.id).instanceId : null;
    if (agentAtWorkOn(task, Date.now(), codeAt)) {
      return result({
        reason: "live",
        headline: `An agent is still working on ${label} ${on}.`,
        detail: "Wait for its session to end, or stop it, before moving the task.",
      });
    }
    if (moving.from) {
      const live = liveMachine(moving.from.id);
      if (live?.connection !== "connected") {
        return result({
          reason: "offline",
          headline: `${moving.from.name} can't be reached, so its work can't be checked.`,
          detail: `Take ${label} back without it, or wait until it's back.`,
        });
      }
      // A machine keeps no copy of the task to read its code from (ADR 0042): a reassign stops it there and has it push
      // first, so the move goes that way.
      return result({
        reason: "destination",
        headline: `${label} runs on ${moving.from.name}.`,
        detail: `Reassign it from the task's panel first: ${moving.from.name} stops its agent and pushes its work, and the next machine goes on from there.`,
      });
    }
    let state: TaskCodeState;
    try {
      state = await codeState(task);
    } catch (error) {
      return result({ reason: "outdated", headline: `${label} can't move yet.`, detail: messageOf(error) });
    }
    const left = codeStateRefusal(state, "this machine");
    return result(left, state.branch);
  };

  /** Takes the task back after a launch there failed: asked first, by force when the machine doesn't answer. */
  const takeBack = async (taskId: string, machineName: string, actor: string): Promise<boolean> => {
    try {
      await deps.sync().release(taskId, {}, actor);
      return true;
    } catch (error) {
      log.warn(`[fleet] couldn't take a task back from ${machineName} after its launch failed: ${messageOf(error)}`);
    }
    try {
      await deps.sync().release(taskId, { force: true }, actor);
      return true;
    } catch (error) {
      log.warn(`[fleet] couldn't take a task back by force: ${messageOf(error)}`);
      return false;
    }
  };

  return {
    target,
    move,
    pickNow,
    picksNow,
    unpicked: (taskId) => unpickedOf(taskId, pickNow(taskId)),
    check,
    startsOn(taskId, kind, holder) {
      if (holder) {
        checkMachine(deps.services().tasks.summary(taskId), holder, kind, true);
        return holder;
      }
      check(taskId, kind);
      return target(taskId);
    },
    moveCheck,
    async t3Options(taskId, choice, moveTo) {
      check(taskId, "t3", moveTo);
      const machine = target(taskId, moveTo);
      if (!machine) throw new AppError("VALIDATION", "This task's sessions run here");
      const task = deps.services().tasks.summary(taskId);
      return (await deps.remote().t3Before(machine, {
        op: "projectOptions",
        projectId: task.projectId,
        task: { labels: task.labels, suggestedModel: task.suggestedModel },
        ...(choice ? { choice } : {}),
      })) as T3LaunchOptions;
    },
    async around(taskId, kind, actor, launch, validate, moveTo) {
      // Checked before `target`: once the first launch has handed the task over it no longer has one, and a second
      // session started there meanwhile would be left behind if the first fails and the task is taken back.
      assertFree(taskId);
      const moving = move(taskId, moveTo);
      if (moving) return moveThenLaunch(taskId, moveTo!, moving, kind, actor, launch, validate);
      // On Any machine, the machine is picked now, with the latest word of each (ADR 0039).
      const picked = pickNow(taskId);
      assertPicked(taskId, picked);
      const machine = picked?.machineId ? { id: picked.machineId, name: picked.name } : target(taskId);
      if (!machine) return launch();
      // Marked first: a check that waits must not let a second launch past the guard above.
      launching.set(taskId, "launch");
      try {
        await validate?.();
        checkMachine(deps.services().tasks.summary(taskId), machine, kind);
        // Recorded only once this launch is the one handing the task over, so one that lost the race to Sail leaves
        // Sail's pick as it is.
        let recorded = false;
        const reason = picked?.machineId ? picked.reason : null;
        const owned = () => {
          if (reason === null) return;
          deps.services().machinePicks.picked(taskId, machine, reason, { actor });
          recorded = true;
        };
        await deps
          .sync()
          .handOver(taskId, machine.id, actor, { owned })
          .catch((error: unknown) => {
            if (recorded) deps.services().machinePicks.failed(taskId, machine.id);
            throw error;
          });
        const launched = await launch().catch(async (error: unknown) => {
          const back = await tookBack(taskId, machine, actor, error);
          if (recorded) deps.services().machinePicks.failed(taskId, machine.id);
          throw back;
        });
        return launched;
      } finally {
        launching.delete(taskId);
      }
    },
    async choose(taskId, runOn, actor, place) {
      // Before the choice is saved: a change to the task meanwhile would fail the hand-over going on.
      assertFree(taskId);
      // Cortex keeps the task until it starts, so the pick can change until then and no edit waits for the
      // machine (fleet.md#choosing-a-machine-on-cortex).
      const task = deps.services().tasks.summary(taskId);
      // Never placed on the status alone: a pick made before an agent started the task is no yes to start it.
      if (!place || !goesAtPick(task)) return deps.services().tasks.setRunOn(taskId, runOn, actor);
      if (runOn === null || runOn === RUN_HERE || isPickedByBoard(runOn)) {
        throw new AppError("VALIDATION", `${taskLabel(task)} has started, so it goes to a machine now: name one`);
      }
      return deps.sync().handOver(taskId, runOn, actor, { picked: { approving: place.approving } });
    },
  };

  /**
   * A session that writes code on another machine than the one with the task's code: checked again here (the
   * window's check may be minutes old), then the task is handed to the new one, and the session starts there. Not its dependents: a move is for this session, not what the task blocks.
   */
  async function moveThenLaunch<T>(
    taskId: string,
    moveTo: string,
    moving: { from: Where; to: Where },
    kind: LaunchKind,
    actor: string,
    launch: () => Promise<T>,
    validate?: () => void | Promise<void>,
  ): Promise<T> {
    launching.set(taskId, "launch");
    try {
      const checked = await moveCheck(taskId, moveTo, kind);
      if (checked.refusal) {
        throw new AppError("CONFLICT", `${checked.refusal.headline} ${checked.refusal.detail}`);
      }
      // What the launch would refuse wherever it runs (here too), before the task is moved for it.
      await validate?.();
      const label = () => taskLabel(deps.services().tasks.summary(taskId));
      // Only from Cortex to a machine: a move away from a machine is refused above, for a reassign to make, and Cortex
      // has no folder for a task to move to.
      if (!moving.to) throw new AppError("CONFLICT", `${label()} can't move to Cortex: it has no folder to run it in.`);
      await deps.sync().handOver(taskId, moving.to.id, actor);
      logInfo(log, "fleet", `moved ${label()} from this machine to ${moving.to.name}`);
      const to = moving.to;
      return await launch().catch(async (error: unknown) => {
        throw await tookBack(taskId, to, actor, error);
      });
    } finally {
      launching.delete(taskId);
    }
  }

  /** The launch's error, once the task is taken back, saying where the task is now. */
  async function tookBack(
    taskId: string,
    machine: { id: string; name: string },
    actor: string,
    error: unknown,
  ): Promise<AppError> {
    const label = taskLabel(deps.services().tasks.summary(taskId));
    const back = await takeBack(taskId, machine.name, actor);
    const after = back
      ? `${label} was taken back from ${machine.name}.`
      : `${label} is still on ${machine.name}; pull it back from the task's panel.`;
    const said = `${messageOf(error).replace(/[.\s]+$/, "")}. ${after}`;
    return error instanceof AppError ? new AppError(error.code, said, error.details) : new AppError("CONFLICT", said);
  }
}

/** A runner's: it holds no task for another machine, so every session starts where it is. */
export const noLaunchHandOver: LaunchHandOver = {
  target: () => null,
  move: () => null,
  pickNow: () => null,
  picksNow: () => ({}),
  unpicked: () => null,
  check: () => {},
  startsOn: () => null,
  moveCheck: () => Promise.reject(new AppError("VALIDATION", "This task's sessions run here")),
  t3Options: () => Promise.reject(new AppError("VALIDATION", "This task's sessions run here")),
  around: (_taskId, _kind, _actor, launch) => launch(),
  choose: () =>
    Promise.reject(new AppError("VALIDATION", "This machine works for a board; choose where a task runs there")),
};
