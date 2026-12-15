import {
  SAIL_ACTIVE_STATUSES,
  RUN_HERE,
  TaskCodeState,
  agentAtWorkOn,
  codeMachineOf,
  handsOverAtLaunch,
  fleetTaskCodePath,
  machineT3Unavailable,
  movesForCode,
  taskLabel,
  type MachinePick,
  type MoveCheck,
  type T3LaunchOptions,
  type TaskDetail,
  type TaskSummary,
} from "@repo/contracts";
import { defaultBranchOf } from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { RunGit } from "../backup.ts";
import { codeStateRefusal, taskCodeState } from "../codeState.ts";
import { noSshRoute, sshRouteOf } from "../remoteTerminal.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import type { Services } from "../../services/types.ts";
import { logInfo, messageOf, type Logger } from "../util.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import type { FleetSync } from "./sync.ts";

// Hand-over at launch (ADR 0020, docs/features/fleet.md#choosing-the-machine): a session started from the
// hand-off window, or a custom hand-off, on a Backlog task set to run on a machine hands the task there first, then
// starts through the routes a held task's sessions take. A Planned task is started by Sail's Start planned
// (startOn.ts). A started one stays where it started, unless a session that writes code is started on it on another
// machine (#234): then the task moves there first, once the machine with its code has pushed everything and nothing
// works on it there (`moveCheck`). Picking a machine in the task's panel hands it over without a launch (`choose`,
// ADR 0023).

/** What starts: a thread in the machine's T3 Code, or a CLI session over SSH in tmux there. */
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
  /**
   * Why a session started on the task now has no machine to go to when it is on Any machine and none can take it
   * (`No machine can take #7 now: …`); null otherwise.
   */
  unpicked(taskId: string): string | null;
  /** Throws an AppError saying why when the target machine can't take the task for this kind of session. */
  check(taskId: string, kind: LaunchKind, moveTo?: string | null): void;
  /** Whether the task can move to `to` for a session that writes code, and why not (#234). */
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
   * The task panel's pick (ADR 0023): saves the task's Run on, then hands the task to the machine it resolves to, if
   * any. A hand-over that fails keeps the choice, and the error says the board still holds the task; choosing the same
   * machine again tries it again.
   */
  choose(taskId: string, runOn: string | null, actor: string): Promise<TaskDetail>;
}

export function createLaunchHandOver(deps: {
  services: () => Services;
  fleet: () => Pick<FleetIntegration, "list" | "can" | "checkouts" | "request">;
  sync: () => Pick<FleetSync, "handOver" | "handingOver" | "handOverDependents" | "release" | "pullBack">;
  remote: () => Pick<RemoteWork, "t3Before">;
  /** Reads the board's checkout when the task's code is here. */
  runGit: RunGit;
  /** The cortex role, where no project has a folder and a machine has one by its repository. */
  inCloud?: boolean;
  /** A cloud server's pick for a task on Any machine (picking.ts, fleet.md#any-machine). */
  pick?: (taskId: string) => MachinePick;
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
  const pickNow = (taskId: string): MachinePick | null => {
    if (!deps.pick) return null;
    const s = deps.services();
    if (!handsOverAtLaunch(s.tasks.summary(taskId), deps.inCloud)) return null;
    const where = taskRunsOn(s, taskId);
    return where.any && !where.machineId ? deps.pick(taskId) : null;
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
    if (!handsOverAtLaunch(task, deps.inCloud)) return null;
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

  const liveMachine = (id: string) =>
    deps
      .fleet()
      .list()
      .machines.find((m) => m.id === id);

  /** Throws when the project's folder on `machine` is known not to be there. */
  const checkFolder = (task: TaskSummary, machine: { id: string; name: string }): void => {
    const fleet = deps.fleet();
    const project = deps.services().projects.get(task.projectId);
    // Only what the machine reported: one not heard from yet is left to refuse the hand-over itself.
    const checkout =
      project.workspaceRoot || (deps.inCloud && project.repository)
        ? fleet.checkouts(machine.id)?.find((c) => c.projectId === project.id)
        : undefined;
    const projects = `Settings › Fleet › ${machine.name} › Projects`;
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

  /** Throws when `machine` can't take the task for this kind of session. */
  const checkMachine = (task: TaskSummary, machine: { id: string; name: string }, kind: LaunchKind): void => {
    const s = deps.services();
    const fleet = deps.fleet();
    const live = liveMachine(machine.id);
    if (live?.connection !== "connected") {
      throw new AppError(
        "CONFLICT",
        `${machine.name} can't be reached, so ${taskLabel(task)} can't be handed to it for this session. Choose ${deps.inCloud ? "another machine" : "This machine"}, or try again once it's connected.`,
      );
    }
    checkFolder(task, machine);
    if (kind === "t3") {
      if (fleet.can(machine.id, "launchHandOver") === false) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't start a T3 Code thread for a task it doesn't hold yet; update it first`,
        );
      }
      const t3 = machineT3Unavailable(machine.name, live.t3);
      if (t3) throw new AppError("CONFLICT", t3);
    } else if (deps.inCloud) {
      // A cloud board has no terminal: the machine starts the session by itself (detachedSessions.ts).
      if (fleet.can(machine.id, "detachedSessions") === false) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't start a session by itself; update it first`,
        );
      }
    } else {
      if (fleet.can(machine.id, "sessions") === false) {
        throw new AppError("CONFLICT", `${machine.name} runs a version that can't start sessions; update it first`);
      }
      // A CLI session there opens over SSH: without a route, handing the task over would only be undone.
      if (!sshRouteOf(s.fleet.get(machine.id).routes)) throw noSshRoute(machine);
    }
  };

  /** What the machine with the task's code has that origin doesn't: asked of a runner, read with git here. */
  const codeState = async (task: TaskSummary, from: Where): Promise<TaskCodeState> => {
    const s = deps.services();
    if (from) {
      const res = await deps.fleet().request(from.id, fleetTaskCodePath(task.id), { method: "GET" });
      if (!res.ok) throw new AppError("CONFLICT", `${from.name} couldn't say what of ${taskLabel(task)} is pushed`);
      return TaskCodeState.parse(await res.json());
    }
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

    // Its project waits for its held tasks to come back (services/heldIntents.ts): pulling the task back would archive
    // or delete the project under the session, and handing it over is refused anyway.
    const waiting = s.projects.get(task.projectId).waiting;
    if (waiting) {
      const done = waiting.action === "delete" ? "deleted" : "archived";
      const are = waiting.tasks.length === 1 ? "is" : "are";
      return result({
        reason: "project",
        headline: `${label}'s project is ${done} once ${waiting.tasks.join(", ")} ${are} back.`,
        detail: "Cancel that in the project's settings to move the task.",
      });
    }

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
      if (deps.fleet().can(moving.from.id, "codeState") === false) {
        return result({
          reason: "outdated",
          headline: `${moving.from.name} runs a version that can't say whether its work is pushed.`,
          detail: `Update it first, or pull ${label} back from the task's panel.`,
        });
      }
    }
    let state: TaskCodeState;
    try {
      state = await codeState(task, moving.from);
    } catch (error) {
      return result({ reason: "outdated", headline: `${label} can't move yet.`, detail: messageOf(error) });
    }
    const left = codeStateRefusal(state, moving.from?.name ?? "this machine");
    return result(left, state.branch);
  };

  /**
   * A session started on a task its picked machine holds and hasn't started yet: the user's start is the go-ahead,
   * given here before the launch is sent, so the board can't also take the task back and pick again once the session
   * is going (ADR 0039). Refused when the board already took it back, and while the machine can't be reached: given
   * then, a launch that never got there would leave the task counted as started, and a drop-out would flag it instead of
   * picking again.
   */
  const goAheadForHolder = (taskId: string): void => {
    const s = deps.services();
    const holder = s.holds.get(taskId)?.machineId;
    if (!holder || !s.machinePicks.mustAsk(taskId, holder)) return;
    if (liveMachine(holder)?.connection !== "connected") {
      const label = taskLabel(s.tasks.summary(taskId));
      throw new AppError(
        "CONFLICT",
        `${s.fleet.get(holder).name} can't be reached, so ${label} can't start there now. ` +
          "If it stays away, the board takes the task back and picks another machine",
      );
    }
    const said = s.machinePicks.goAhead(taskId, holder);
    if (!said.given) throw new AppError("CONFLICT", said.why);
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
    unpicked: (taskId) => unpickedOf(taskId, pickNow(taskId)),
    check,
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
      if (!machine) {
        goAheadForHolder(taskId);
        return launch();
      }
      // Marked first: a check that waits must not let a second launch past the guard above.
      launching.set(taskId, "launch");
      try {
        await validate?.();
        checkMachine(deps.services().tasks.summary(taskId), machine, kind);
        // The user's own start: the machine needs no go-ahead for it. Recorded only once this launch is the one handing
        // the task over, so one that lost the race to Sail leaves Sail's pick as it is.
        let recorded = false;
        const reason = picked?.machineId ? picked.reason : null;
        const owned = () => {
          if (reason === null) return;
          deps.services().machinePicks.picked(taskId, machine, reason, { goAhead: true, actor });
          recorded = true;
        };
        // Alone: if the launch fails the task comes back, and what it blocks shouldn't be left there without it.
        await deps
          .sync()
          .handOver(taskId, machine.id, actor, { alone: true, owned })
          .catch((error: unknown) => {
            if (recorded) deps.services().machinePicks.failed(taskId, machine.id);
            throw error;
          });
        const launched = await launch().catch(async (error: unknown) => {
          const back = await tookBack(taskId, machine, actor, error);
          if (recorded) deps.services().machinePicks.failed(taskId, machine.id);
          throw back;
        });
        await deps.sync().handOverDependents(taskId, machine.id, actor);
        return launched;
      } finally {
        launching.delete(taskId);
      }
    },

    async choose(taskId, runOn, actor) {
      // Before the choice is saved: a change to the task meanwhile would fail the hand-over going on.
      assertFree(taskId);
      const s = deps.services();
      const saved = s.tasks.setRunOn(taskId, runOn, actor);
      // A cloud server keeps the task until it starts, so the pick can change until then and no edit waits for the
      // machine (fleet.md#choosing-a-machine-on-cortex).
      if (deps.inCloud) return saved;
      const where = taskRunsOn(s, taskId);
      if (!where.machineId) return saved;
      const machine = { id: where.machineId, name: where.machineName ?? s.fleet.get(where.machineId).name };
      launching.set(taskId, "pick");
      try {
        if (liveMachine(machine.id)?.connection !== "connected") {
          throw new AppError("CONFLICT", `${machine.name} can't be reached`);
        }
        checkFolder(saved, machine);
        return await deps.sync().handOver(taskId, machine.id, actor);
      } catch (error) {
        // Where the task is comes first: a toast clips a long reason.
        const said =
          `This board still holds ${taskLabel(saved)}: ${messageOf(error).replace(/[.\s]+$/, "")}. ` +
          `Choose ${machine.name} again to hand it over.`;
        throw error instanceof AppError
          ? new AppError(error.code, said, error.details)
          : new AppError("CONFLICT", said);
      } finally {
        launching.delete(taskId);
      }
    },
  };

  /**
   * A session that writes code on another machine than the one with the task's code (#234): checked again here (the
   * window's check may be minutes old), then the task is pulled back from its machine, handed to the new one, and the
   * session starts there. Not its dependents: a move is for this session, not what the task blocks.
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
      if (moving.from) await deps.sync().pullBack(taskId, {}, actor);
      if (!moving.to) {
        logInfo(log, "fleet", `moved ${label()} from ${moving.from?.name ?? "this machine"} to this machine`);
        return await launch();
      }
      await deps.sync().handOver(taskId, moving.to.id, actor, { alone: true });
      logInfo(log, "fleet", `moved ${label()} from ${moving.from?.name ?? "this machine"} to ${moving.to.name}`);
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
  unpicked: () => null,
  check: () => {},
  moveCheck: () => Promise.reject(new AppError("VALIDATION", "This task's sessions run here")),
  t3Options: () => Promise.reject(new AppError("VALIDATION", "This task's sessions run here")),
  around: (_taskId, _kind, _actor, launch) => launch(),
  choose: () =>
    Promise.reject(new AppError("VALIDATION", "This machine works for a board; choose where a task runs there")),
};
