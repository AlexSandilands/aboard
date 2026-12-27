import {
  ANY_MACHINE,
  handsOverAtLaunch,
  machineListPhrase,
  machineListValue,
  needsApproval,
  RUN_HERE,
  type Project,
  type TaskSummary,
  taskTarget,
  type TaskTarget,
} from "@repo/contracts";
import { z } from "zod";
import type { AppContext } from "../app.ts";
import { AppError } from "../errors.ts";
import { taskRunsOn } from "../services/machines/runOn.ts";
import { WHOSE_CHOICE } from "./format.ts";

// The machine a task runs on, as agents name it, and what they are told about it (docs/features/mcp.md#machines). Only
// the user picks one: an agent passes on the machine the user named, and asks when a task has none.

export const machineField = z
  .string()
  .trim()
  .min(1)
  .describe(
    "The connected machine the task runs on, by its name or id (list_machines lists them). Set it only when the user " +
      "has named the machine; ask when it matters and they haven't, and never pick one yourself. Left out, the " +
      "project's default applies. It only says where the task will run: the task moves there when it starts. " +
      '"any" lets the board pick a ready machine with room as the task starts; pass it too only when the user has ' +
      "said so. For several, pass machines or exceptMachines instead. On an epic it is where the epic's tasks run " +
      "unless a task names its own.",
  );

const machineNames = z.array(z.string().trim().min(1)).min(1).max(50);

export const machinesField = machineNames.describe(
  'Several machines the task may run on, by name or id (["engine", "bridge"]): the board picks a ready one of them ' +
    "with room as the task starts, and no other. Set it only when the user named these machines. Pass one of machine, " +
    "machines and exceptMachines.",
);

export const exceptMachinesField = machineNames.describe(
  'Any machine but these, by name or id (["shuttle"]): the board picks among the others as the task starts, one ' +
    "connected later included. Set it only when the user named the machines to leave out.",
);

export interface MachineArgs {
  machine?: string | null | undefined;
  machines?: string[] | undefined;
  exceptMachines?: string[] | undefined;
}

/**
 * The `runOn` value an agent's machine arguments ask for: null follows the epic or project, undefined leaves it as it
 * is. Throws VALIDATION when they say two things, or name a machine the board doesn't have.
 */
export function machineArgs(ctx: AppContext, args: MachineArgs): string | null | undefined {
  if ([args.machine, args.machines, args.exceptMachines].filter((arg) => arg !== undefined).length > 1) {
    throw new AppError(
      "VALIDATION",
      "Pass one of machine, machines and exceptMachines: each says where the task runs.",
    );
  }
  const refs = (names: string[]) => names.map((name) => machineRef(ctx, name));
  if (args.machines) return machineListValue("only", refs(args.machines));
  if (args.exceptMachines) return machineListValue("except", refs(args.exceptMachines));
  return args.machine == null ? args.machine : machineRef(ctx, args.machine, { any: true });
}

const listed = (names: readonly string[]): string =>
  names.length > 0 ? `Connected machines: ${names.join(", ")}.` : "No machine is connected to the board.";

/**
 * The `runOn` value for the machine an agent named, checked before anything is saved. Throws VALIDATION for one the
 * board doesn't have, or a name two machines share.
 */
export function machineRef(ctx: AppContext, value: string, opts: { any?: boolean } = {}): string {
  const machines = ctx.services.fleet.list();
  // Any machine is where a task starts (ADR 0039); a machine called "any" is still found by its name below.
  const anyMachine =
    /^any( machine)?$/i.test(value) && !machines.some((m) => m.name.toLowerCase() === value.toLowerCase());
  if (anyMachine && opts.any) return ANY_MACHINE;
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
    throw new AppError(
      "VALIDATION",
      `This board runs nothing itself, so a task needs a machine to run on. ${listed(machines.map((m) => m.name))}`,
    );
  }
  throw new AppError(
    "VALIDATION",
    `No connected machine is called "${value}". ${listed(machines.map((m) => m.name))} Ask the user which one they mean.`,
  );
}

/**
 * The machine a new task of the project is made with, asked before it is made. One that is refused (the project isn't
 * set up there) doesn't fail the call: the task is made on no machine, and `note` says so. It never follows its epic or
 * project instead, which could start it on a machine the user didn't name.
 */
export function newTaskRunOn(
  ctx: AppContext,
  projectId: string,
  runOn: string | null,
): { runOn: string | null; note: string } {
  if (runOn === null) return { runOn, note: "" };
  try {
    ctx.services.projects.machineChoice(projectId, runOn);
    return { runOn, note: "" };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const why = error.message.replace(/[.\s]+$/, "");
    return {
      runOn: RUN_HERE,
      note: ` Its machine wasn't set: ${why}. So it is on no machine, and starts nowhere until one is chosen.`,
    };
  }
}

/** Why the machine can't take a task of the project now, from the fleet's last word of it; null when it can. */
export const waitOf = (
  ctx: AppContext,
  machineId: string,
  project: Project | null,
  target?: TaskTarget,
): string | null => ctx.integrations.fleet.waitFor(machineId, project, undefined, target)?.detail ?? null;

/** `bridge (online, ready; "strong GPU")`: a machine as a choice to put to the user. */
function choiceText(ctx: AppContext, machine: { id: string; name: string; note: string | null }, project: Project) {
  const wait = waitOf(ctx, machine.id, project);
  return `${machine.name} (${wait ?? "online and ready"}${machine.note ? `; "${machine.note}"` : ""})`;
}

/**
 * What a result says of a task and its machine when something is to do: it has none and the user has to say which, or
 * the one it is set to can't take it yet. Null when there is nothing to say. A Backlog task counts too: the user who
 * asked for it is there to answer.
 */
export function machineHint(ctx: AppContext, task: TaskSummary): string | null {
  if (!handsOverAtLaunch(task)) return null;
  const project = ctx.services.projects.get(task.projectId);
  const where = taskRunsOn(ctx.services, task.id);
  // On Any machine the board picks one as the task starts; Sail waits, and says why, while none can take it.
  if (where.any) return null;
  if (where.machineId) {
    const wait = waitOf(ctx, where.machineId, project, taskTarget(task));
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
      "No machine: this board runs nothing itself and no machine is connected to it, so nothing can run the task. The " +
      "user connects one in Settings → Cortex."
    );
  }
  return (
    `No machine: the task has none to run on${where.source === "task" ? "" : " and its project has no default"}, so it ` +
    "can't start. Ask the user which " +
    "machine it should run on, or whether the board should pick a ready one each time (Any machine, or only some), " +
    'then call update_task(machine: "<name>" or "any"), or with machines or exceptMachines for several; never pick ' +
    "one yourself. Connected: " +
    `${machines.map((m) => choiceText(ctx, m, project)).join(", ")}.`
  );
}

/** get_task's line on where a task runs: the hint, or the machine it is set to. Null when there is nothing to say. */
export function machineLine(ctx: AppContext, task: TaskSummary): string | null {
  const hint = machineHint(ctx, task);
  if (hint || !handsOverAtLaunch(task)) return hint;
  const { machineName, source, any, picked, list } = taskRunsOn(ctx.services, task.id);
  const whose = source === "board" ? "" : `${WHOSE_CHOICE[source]}; `;
  const change = "Change it with update_task(machine) only when the user says so)";
  const among = list ? machineListPhrase(list, ctx.services.fleet.list()) : "Any machine";
  if (any && picked && machineName) {
    return `Machine: ${machineName}, picked by the board as it started the task on ${among} (${whose}${picked.reason}). ${change}`;
  }
  if (any) {
    // Why it waits, when no machine could take it now: what the user needs to fix, not something to choose around.
    const now = ctx.integrations.machinePickNow(task.id);
    const waits = now && !now.machineId ? ` It waits, as no machine can take it now: ${now.reason}.` : "";
    return (
      `Machine: ${among} (${whose}the board picks a ready machine with room when Sail or a session starts the task, ` +
      `and stays on the board until then. ${change}${waits}`
    );
  }
  if (!machineName) return null;
  return (
    `Machine: ${machineName} (${whose}the task goes there ` +
    `when Sail or a session starts it, and stays on the board until then. ${change}`
  );
}
