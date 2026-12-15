import { ANY_MACHINE, needsApproval, RUN_HERE, runOnLocked, type Project, type TaskSummary } from "@repo/contracts";
import { z } from "zod";
import type { AppContext } from "../app.ts";
import { AppError } from "../errors.ts";
import { taskRunsOn } from "../services/runOn.ts";
import { WHOSE_CHOICE } from "./format.ts";

// The machine a task runs on, as agents name it, and what they are told about it (docs/features/mcp.md#machines). Only
// the user picks one: an agent passes on the machine the user named, and asks when a cloud board's task has none.

const inCloud = (ctx: AppContext): boolean => ctx.config.role === "cortex";

export const machineField = z
  .string()
  .trim()
  .min(1)
  .describe(
    "The connected machine the task runs on, by its name or id (list_machines lists them). Set it only when the user " +
      "has named the machine; ask when it matters and they haven't, and never pick one yourself. Left out, the " +
      "project's default applies. It only says where the task will run: the task moves there when it starts. " +
      '"here" is the board\'s own computer, which a board in the cloud doesn\'t have. "any", on a board in the ' +
      "cloud, lets the board pick a ready machine with room as the task starts; pass it too only when the user has " +
      "said so. On an epic it is where the epic's tasks run unless a task names its own.",
  );

const listed = (names: readonly string[]): string =>
  names.length > 0 ? `Connected machines: ${names.join(", ")}.` : "No machine is connected to the board.";

/**
 * The `runOn` value for the machine an agent named, checked before anything is saved. Throws VALIDATION for one the
 * board doesn't have, or a name two machines share.
 */
export function machineRef(ctx: AppContext, value: string, opts: { any?: boolean } = {}): string {
  if (ctx.config.role === "runner") {
    throw new AppError("VALIDATION", "Where a task runs is set on the board, not on a machine working for it.");
  }
  const machines = ctx.services.fleet.list();
  // Any machine is where a task starts (ADR 0039); a machine called "any" is still found by its name below.
  const anyMachine =
    /^any( machine)?$/i.test(value) && !machines.some((m) => m.name.toLowerCase() === value.toLowerCase());
  if (anyMachine && opts.any) {
    if (inCloud(ctx)) return ANY_MACHINE;
    throw new AppError(
      "VALIDATION",
      `Any machine is for a board in the cloud: on this one, name the machine. ${listed(machines.map((m) => m.name))}`,
    );
  }
  const byId = machines.find((m) => m.id === value);
  if (byId) return byId.id;
  const named = machines.filter((m) => m.name.toLowerCase() === value.toLowerCase());
  if (named.length > 1) {
    throw new AppError(
      "VALIDATION",
      `${named.length} machines are called ${value}; pass the id of the one the user means: ${named.map((m) => m.id).join(", ")}.`,
    );
  }
  if (named[0]) return named[0].id;
  if (value.toLowerCase() === RUN_HERE) {
    if (!inCloud(ctx)) return RUN_HERE;
    throw new AppError(
      "VALIDATION",
      `This board runs in the cloud, so a task needs a machine to run on. ${listed(machines.map((m) => m.name))}`,
    );
  }
  throw new AppError(
    "VALIDATION",
    `No connected machine is called "${value}". ${listed(machines.map((m) => m.name))} Ask the user which one they mean.`,
  );
}

/**
 * Saves the machine on a task just created, and says where that left it. The task exists either way, so a refusal (the
 * project isn't set up there) is told instead of failing the call.
 */
export function setNewTaskMachine(ctx: AppContext, taskId: string, runOn: string | null, actor: string): string {
  if (runOn === null) return "";
  try {
    ctx.services.tasks.setRunOn(taskId, runOn, actor);
    return "";
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return ` Its machine wasn't set: ${error.message.replace(/[.\s]+$/, "")}.`;
  }
}

/** Why the machine can't take a task of the project now, from the fleet's last word of it; null when it can. */
export const waitOf = (ctx: AppContext, machineId: string, project: Project | null): string | null =>
  ctx.integrations.fleet.waitFor(machineId, project)?.detail ?? null;

/** `bridge (online, ready; "strong GPU")`: a machine as a choice to put to the user. */
function choiceText(ctx: AppContext, machine: { id: string; name: string; note: string | null }, project: Project) {
  const wait = waitOf(ctx, machine.id, project);
  return `${machine.name} (${wait ?? "online and ready"}${machine.note ? `; "${machine.note}"` : ""})`;
}

/** A code task that hasn't started and no machine holds: one whose machine can still be chosen. */
const unstarted = (task: TaskSummary): boolean =>
  !runOnLocked(task) && task.kind !== "epic" && !task.manual && task.archivedAt === null;

/**
 * What a result says of a cloud board's task and its machine when something is to do: it has none and the user has to
 * say which, or the one it is set to can't take it yet. Null elsewhere, and when there is nothing to say. A Backlog
 * task counts too: the user who asked for it is there to answer.
 */
export function machineHint(ctx: AppContext, task: TaskSummary): string | null {
  if (!inCloud(ctx) || !unstarted(task)) return null;
  const project = ctx.services.projects.get(task.projectId);
  const where = taskRunsOn(ctx.services, task.id);
  // On Any machine the board picks one as the task starts; Sail waits, and says why, while none can take it.
  if (where.any) return null;
  if (where.machineId) {
    const wait = waitOf(ctx, where.machineId, project);
    return wait
      ? `Waiting for ${where.machineName}: ${wait}. The task runs there and nowhere else, ` +
          (needsApproval(task) ? "once the user approves it and the machine can take it." : "and starts once it can.")
      : null;
  }
  // With no repository there is no code for a machine to work on.
  if (!project.repository) return null;
  const machines = ctx.services.fleet.list();
  if (machines.length === 0) {
    return (
      "No machine: this board runs in the cloud and no machine is connected to it, so nothing can run the task. The " +
      "user connects one in Settings, Fleet."
    );
  }
  return (
    "No machine: the task has none to run on and its project has no default, so it can't start. Ask the user which " +
    "machine it should run on, or whether the board should pick a ready one each time (Any machine), then call " +
    'update_task(machine: "<name>" or "any"); never pick one yourself. Connected: ' +
    `${machines.map((m) => choiceText(ctx, m, project)).join(", ")}.`
  );
}

/** get_task's line on where a cloud board's task runs: the hint, or the machine it is set to. Null elsewhere. */
export function machineLine(ctx: AppContext, task: TaskSummary): string | null {
  const hint = machineHint(ctx, task);
  if (hint || !inCloud(ctx) || !unstarted(task)) return hint;
  const { machineName, source, any, picked } = taskRunsOn(ctx.services, task.id);
  const whose = source === "board" ? "" : `${WHOSE_CHOICE[source]}; `;
  const change = "Change it with update_task(machine) only when the user says so)";
  if (any && picked && machineName) {
    return `Machine: ${machineName}, picked by the board as it started the task on Any machine (${whose}${picked.reason}). ${change}`;
  }
  if (any) {
    // Why it waits, when no machine could take it now: what the user needs to fix, not something to choose around.
    const now = ctx.integrations.machinePickNow(task.id);
    const waits = now && !now.machineId ? ` It waits, as no machine can take it now: ${now.reason}.` : "";
    return (
      `Machine: Any machine (${whose}the board picks a ready machine with room when Sail or a session starts the task, ` +
      `and stays on the board until then. ${change}${waits}`
    );
  }
  if (!machineName) return null;
  return (
    `Machine: ${machineName} (${whose}the task goes there ` +
    `when Sail or a session starts it, and stays on the board until then. ${change}`
  );
}
