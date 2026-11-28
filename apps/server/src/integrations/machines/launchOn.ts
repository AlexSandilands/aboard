import { handsOverAtLaunch, machineT3Unavailable, taskLabel, type T3LaunchOptions } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { noSshRoute, sshRouteOf } from "../remoteTerminal.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../util.ts";
import type { MachinesIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import type { MachineSync } from "./sync.ts";

// Hand-over at launch (ADR 0020, docs/features/remote-machines.md#choosing-the-machine): a session started from the
// hand-off window, or a custom hand-off, on a Backlog task set to run on a machine hands the task there first, then
// starts through the routes a held task's sessions take. A Planned task is started by Autopilot's Start planned
// (startOn.ts), and a started one stays where it started.

/** What starts: a thread in the machine's T3 Code, or a CLI session over SSH in tmux there. */
export type LaunchKind = "t3" | "session";

export interface LaunchHandOver {
  /** The machine a session started on the task now would hand it to; null when it runs where it is. */
  target(taskId: string): { id: string; name: string } | null;
  /** Throws an AppError saying why when the target machine can't take the task for this kind of session. */
  check(taskId: string, kind: LaunchKind): void;
  /** The T3 launch dialog's options from the target machine's own T3 Code, before the task is handed over. */
  t3Options(taskId: string, choice?: Parameters<RemoteWork["t3Before"]>[1]["choice"]): Promise<T3LaunchOptions>;
  /**
   * Runs `launch`, first handing the task to its target machine when it has one (after `check`, and `validate`, which
   * refuses what the launch would refuse whatever machine it ran on). A launch that fails once the task is there takes
   * it back, and the error says so. One launch at a time hands a task over.
   */
  around<T>(
    taskId: string,
    kind: LaunchKind,
    actor: string,
    launch: () => Promise<T>,
    validate?: () => void,
  ): Promise<T>;
}

export function createLaunchHandOver(deps: {
  services: () => Services;
  machines: () => Pick<MachinesIntegration, "list" | "can" | "checkouts">;
  sync: () => Pick<MachineSync, "handOver" | "handOverDependents" | "release">;
  remote: () => Pick<RemoteWork, "t3Before">;
  log?: Logger;
}): LaunchHandOver {
  const log = deps.log ?? console;
  /** Tasks a launch is handing over: a second launch meanwhile would race it for the same hold. */
  const launching = new Set<string>();

  const target = (taskId: string): { id: string; name: string } | null => {
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    if (!handsOverAtLaunch(task)) return null;
    const where = taskRunsOn(s, taskId);
    if (!where.machineId) return null;
    return { id: where.machineId, name: where.machineName ?? s.machines.get(where.machineId).name };
  };

  const check = (taskId: string, kind: LaunchKind): void => {
    const machine = target(taskId);
    if (!machine) return;
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    const label = taskLabel(task);
    const machines = deps.machines();
    const live = machines.list().machines.find((m) => m.id === machine.id);
    if (live?.connection !== "connected") {
      throw new AppError(
        "CONFLICT",
        `${machine.name} can't be reached, so ${label} can't be handed to it for this session. Choose This machine, or try again once it's connected.`,
      );
    }
    const project = s.projects.get(task.projectId);
    // Only what the machine reported: one not heard from yet is left to refuse the hand-over itself.
    const checkout = project.workspaceRoot
      ? machines.checkouts(machine.id)?.find((c) => c.projectId === project.id)
      : undefined;
    const projects = `Settings › Machines › ${machine.name} › Projects`;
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
    if (kind === "t3") {
      if (machines.can(machine.id, "launchHandOver") === false) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't start a T3 Code thread for a task it doesn't hold yet; update it first`,
        );
      }
      const t3 = machineT3Unavailable(machine.name, live.t3);
      if (t3) throw new AppError("CONFLICT", t3);
    } else {
      if (machines.can(machine.id, "sessions") === false) {
        throw new AppError("CONFLICT", `${machine.name} runs a version that can't start sessions; update it first`);
      }
      // A CLI session there opens over SSH: without a route, handing the task over would only be undone.
      if (!sshRouteOf(s.machines.get(machine.id).routes)) throw noSshRoute(machine);
    }
  };

  /** Takes the task back after a launch there failed: asked first, by force when the machine doesn't answer. */
  const takeBack = async (taskId: string, machineName: string, actor: string): Promise<boolean> => {
    try {
      await deps.sync().release(taskId, {}, actor);
      return true;
    } catch (error) {
      log.warn(`[machines] couldn't take a task back from ${machineName} after its launch failed: ${messageOf(error)}`);
    }
    try {
      await deps.sync().release(taskId, { force: true }, actor);
      return true;
    } catch (error) {
      log.warn(`[machines] couldn't take a task back by force: ${messageOf(error)}`);
      return false;
    }
  };

  return {
    target,
    check,

    async t3Options(taskId, choice) {
      const machine = target(taskId);
      if (!machine) throw new AppError("VALIDATION", "This task's sessions run here");
      check(taskId, "t3");
      const task = deps.services().tasks.summary(taskId);
      return (await deps.remote().t3Before(machine, {
        op: "projectOptions",
        projectId: task.projectId,
        task: { labels: task.labels, suggestedModel: task.suggestedModel },
        ...(choice ? { choice } : {}),
      })) as T3LaunchOptions;
    },

    async around(taskId, kind, actor, launch, validate) {
      // Checked before `target`: once the first launch has handed the task over it no longer has one, and a second
      // session started there meanwhile would be left behind if the first fails and the task is taken back.
      if (launching.has(taskId)) {
        const label = taskLabel(deps.services().tasks.summary(taskId));
        throw new AppError("CONFLICT", `A session is already starting on ${label}; try again once it has`);
      }
      const machine = target(taskId);
      if (!machine) return launch();
      validate?.();
      check(taskId, kind);
      launching.add(taskId);
      try {
        // Alone: if the launch fails the task comes back, and what it blocks shouldn't be left there without it.
        await deps.sync().handOver(taskId, machine.id, actor, { alone: true });
        const launched = await launch().catch(async (error: unknown) => {
          throw await tookBack(taskId, machine, actor, error);
        });
        await deps.sync().handOverDependents(taskId, machine.id, actor);
        return launched;
      } finally {
        launching.delete(taskId);
      }
    },
  };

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
  check: () => {},
  t3Options: () => Promise.reject(new AppError("VALIDATION", "This task's sessions run here")),
  around: (_taskId, _kind, _actor, launch) => launch(),
};
