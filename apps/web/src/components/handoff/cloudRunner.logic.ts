// What a cloud board's menus say of the things that run on a computer (docs/features/cortex.md#in-the-web-app). The
// server has none of its own, so a T3 Code thread starts on the connected machine that has the task, or not at all.
import { runOnLocked, type AgentHarness, type HandoffAvailability, type Machine, type Project } from "@repo/contracts";
import { machineUsable, runsOnMachines, type Placement, type RunOnTask } from "~/components/task/runOn.logic";

/**
 * Why a thread can't start on a task yet, as the line under its menu entry: what is missing, and what to do about it.
 * For a task with no machine to start on; one that has a machine follows that machine's T3 Code (heldT3Entry).
 */
export function cloudThreadHint(
  task: RunOnTask,
  placement: Placement,
  project: Pick<Project, "workspaceRoot" | "repository"> | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
): string {
  if (!machines.some((m) => machineUsable(m))) return "Needs a runner: connect a machine to this board first";
  if (task.kind === "epic")
    return "Needs a runner, and an epic has none: copy its prompt, or start its tasks one by one";
  if (!runsOnMachines(project, true))
    return "Needs a runner: give the project its repository first, so a machine can have it";
  if (placement.state === "will") {
    return `Needs a runner: pick ${placement.machine.name} under Run on to hand the task over now`;
  }
  if (runOnLocked(task)) return "Needs a runner: move the task back to Planned to choose its machine";
  return "Needs a runner: choose a machine under Run on first";
}

/**
 * What a task's custom hand-offs can start. In the cloud a T3 Code one starts where a plain thread does, on the machine
 * that has the task (`heldT3`, its entry from useHeldT3Entry), since the server has no T3 Code for `canStartT3` to find.
 */
export const customHandoffStarts = ({
  inCloud,
  canStartT3,
  heldT3,
  clis,
}: {
  inCloud: boolean;
  canStartT3: boolean;
  heldT3: { enabled: boolean } | null;
  clis: readonly AgentHarness[];
}): HandoffAvailability => ({ t3: inCloud ? heldT3?.enabled === true : canStartT3, clis });

/** Why no CLI session can be opened from a cloud board, with a machine connected or without. */
export const CLOUD_SESSION_HINT =
  "Opens in a terminal, which a board in the cloud hasn't got. Copy the prompt, and start one on your computer";

/** Why a session can't be reopened from a cloud board. */
export const CLOUD_RESUME_HINT =
  "Opens in a terminal, which a board in the cloud hasn't got. Copy the resume command, and run it where the session ran";
