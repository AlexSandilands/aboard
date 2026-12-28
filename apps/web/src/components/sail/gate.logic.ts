import {
  approvalText,
  awaitsGo,
  originText,
  waitsToStart,
  type TaskGate,
  type TaskStatus,
  type TaskSummary,
} from "@repo/contracts";

/**
 * Where a task stands at the approval gate (docs/features/cortex.md#approval), for its Sail
 * section. `at` is when it was approved, and `go` what an approved task still waits for.
 */
export type GateNotice =
  /** `listed`: it is one of the tasks "Start these tasks?" lists, which its section links to. */
  { needed: true; text: string; listed: boolean } | { needed: false; text: string; at: string; go: string | null };

const pastPlanned = (status: TaskStatus | undefined): boolean => status === "in_progress" || status === "review";

/**
 * How the owner approves it. There is no Approve button: turning Sail on, moving it to Planned and starting it approve
 * the task as it is then. One already flagged or in Planned was flagged or moved by someone else, or changed since.
 */
function howToApprove(task: { sail?: boolean | null; status?: TaskStatus }, listed: boolean): string {
  const past = pastPlanned(task.status);
  const wait = past
    ? "Nothing starts on it, and Sail doesn't merge it, until you approve it"
    : "Nothing starts on it until you approve it";
  if (listed) {
    return `${wait}. Sail is on for it, but that didn't approve it: someone else turned it on, or it changed since you did. Say yes to it with the others that wait, or start a thread from the hand-off menu.`;
  }
  if (task.sail === true) {
    return `${wait}. Sail is on for it, but that didn't approve it: someone else turned it on, or it changed since you did. Turn Sail off and on again, or start a thread from the hand-off menu.`;
  }
  if (task.status === "planned") {
    return `${wait}. It is in Planned, but that didn't approve it: someone else moved it there, or it changed since you did. Turn Sail on for it, or start a thread from the hand-off menu.`;
  }
  if (past) return `${wait}: turn on “Sail may start it”, or start a thread from the hand-off menu.`;
  return `${wait}: turn Sail on for it, move it to Planned, or start a thread from the hand-off menu.`;
}

/** How the owner gives a Trusted machine's task its go: past Planned, where an agent took it, there is a merge to allow. */
function howToGo(task: { sail?: boolean | null; status?: TaskStatus }): string {
  if (!pastPlanned(task.status)) {
    return "Nothing starts on it until you move it to Planned or start a thread from the hand-off menu.";
  }
  const how = task.sail === true ? "turn “Sail may start it” off and on again" : "turn on “Sail may start it”";
  return `Nothing starts on it, and Sail doesn't merge it, until you ${how} or start a thread from the hand-off menu.`;
}

/** Who added the task. The owner's own task is approved as it is made, so one that waits was changed since. */
function addedBy({ origin, approval }: TaskGate): string {
  // Rewritten while it was In Progress, before any machine had it: it keeps its approval, which is for another text.
  if (approval) return "Someone else changed it since you approved it.";
  if (!origin) return "Not approved yet.";
  if (origin.kind === "owner" && origin.cameFrom === null) {
    return "You added this, and someone else changed it since you approved it.";
  }
  return `Added by ${originText(origin)}.`;
}

/** What the Sail section says about the gate: nothing on a board without one, or for a task it doesn't hold. */
export function gateNotice(
  task: Pick<TaskSummary, "kind" | "manual" | "gate"> & Partial<Pick<TaskSummary, "sail" | "status" | "archivedAt">>,
): GateNotice | null {
  const gate = task.gate;
  if (!gate || task.kind === "epic" || task.manual) return null;
  if (gate.needed) {
    const { sail = null, status = "backlog", archivedAt = null } = task;
    const listed = waitsToStart({ ...task, sail, status, archivedAt });
    return { needed: true, text: `${addedBy(gate)} ${howToApprove(task, listed)}`, listed };
  }
  if (!gate.approval) return null;
  // A task approved as the owner made it says where it came from in the approval itself.
  const added = gate.origin && gate.approval.how !== "own" ? `Added by ${originText(gate.origin)}. ` : "";
  // A Trusted machine's task is approved, but waits for the owner's go.
  const go = awaitsGo(gate.approval) && task.status !== "done" ? howToGo(task) : null;
  return { needed: false, text: `${added}Approved ${approvalText(gate.approval)}`, at: gate.approval.at, go };
}
