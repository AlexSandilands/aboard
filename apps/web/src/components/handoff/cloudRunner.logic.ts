// What a cloud board's menus say of the things that run on a computer (docs/features/cortex.md#in-the-web-app). The
// server has none of its own, so a T3 Code thread or a CLI session starts on the connected machine that has the task,
// or not at all.
import {
  runOnLocked,
  type AgentHarness,
  type HandoffAvailability,
  type Machine,
  type MachinePick,
  type Project,
} from "@repo/contracts";
import { machineUsable, runsOnMachines, type RunOnTask } from "~/components/task/runOn.logic";

/**
 * Why a thread or session can't start on a task yet, as the line under its menu entry: what is missing, and what to do
 * about it. For a task with no machine to start on; one that has a machine follows that machine's T3 Code
 * (heldT3Entry) and CLIs (heldHandoffClis).
 */
export function cloudThreadHint(
  task: RunOnTask,
  project: Pick<Project, "workspaceRoot" | "repository"> | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
  anyPick?: MachinePick | null,
): string {
  if (!machines.some((m) => machineUsable(m))) return "Needs a runner: connect a machine to this board first";
  // On Any machine: the board found none to pick (ADR 0039).
  if (anyPick && anyPick.machineId === null) return `Needs a runner: no machine can take it now (${anyPick.reason})`;
  if (task.kind === "epic")
    return "Needs a runner, and an epic has none: copy its prompt, or start its tasks one by one";
  if (!runsOnMachines(project, true))
    return "Needs a runner: give the project its repository first, so a machine can have it";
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

/** Why a session that ran on no connected machine can't be reopened from a cloud board. */
export const CLOUD_RESUME_HINT =
  "It ran on a computer this board doesn't reach. Copy the resume command, and run it where the session ran";

/** What opening a session on a machine does from a cloud board: there's no terminal to open it in here. */
export const cloudOpenTitle = (machine: string): string =>
  `Open on ${machine}: resumed there in tmux if it ended, then copy the command that attaches to it`;
