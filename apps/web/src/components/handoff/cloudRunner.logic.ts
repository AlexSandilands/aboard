// What the board's menus say of the things that run on a computer (docs/features/cortex.md#in-the-web-app). The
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
 * Why a thread or session can't start on a task yet, said once under the menu's entries: what to do about it. For a task with no machine to start on; one that has a machine follows that machine's T3 Code
 * (heldT3Entry) and CLIs (heldHandoffClis).
 */
export function cloudThreadHint(
  task: RunOnTask,
  project: Pick<Project, "workspaceRoot" | "repository"> | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
  anyPick?: MachinePick | null,
): string {
  if (!machines.some((m) => machineUsable(m))) return "Connect a machine first";
  // On Any machine: the board found none to pick (ADR 0039).
  if (anyPick && anyPick.machineId === null) return `No machine can take it now: ${anyPick.reason}`;
  if (task.kind === "epic") return "Start its tasks one by one, or copy its prompt";
  if (!runsOnMachines(project)) return "Give the project its repository first";
  if (runOnLocked(task)) return "Move it back to Planned to choose a machine";
  return "Choose a machine under Run on first";
}

/**
 * What a task's custom hand-offs can start. A T3 Code one starts where a plain thread does, on the machine that has the
 * task (`heldT3`, its entry from useHeldT3Entry), since the server has no T3 Code of its own.
 */
export const customHandoffStarts = ({
  heldT3,
  clis,
}: {
  heldT3: { enabled: boolean } | null;
  clis: readonly AgentHarness[];
}): HandoffAvailability => ({ t3: heldT3?.enabled === true, clis });

/** Why a session that ran on no connected machine can't be reopened from the board. */
export const CLOUD_RESUME_HINT =
  "It ran on a computer this board doesn't reach. Copy the resume command, and run it where the session ran";

/** What opening a session on a machine does from the board: there's no terminal to open it in here. */
export const cloudOpenTitle = (machine: string): string =>
  `Open on ${machine}: resumed there in tmux if it ended, then copy the command that attaches to it`;
