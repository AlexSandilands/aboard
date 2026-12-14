import { approvalText, originText, type TaskGate, type TaskSummary } from "@repo/contracts";

/**
 * Where a task stands at the approval gate of a board in the cloud (docs/features/cortex.md#approval), for its Sail
 * section. `at` is when it was approved.
 */
export type GateNotice = { needed: true; text: string } | { needed: false; text: string; at: string };

const HOW_TO_APPROVE =
  "Nothing starts on it until you approve it. Starting a thread from the hand-off menu approves it.";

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
export function gateNotice(task: Pick<TaskSummary, "kind" | "manual" | "gate">): GateNotice | null {
  const gate = task.gate;
  if (!gate || task.kind === "epic" || task.manual) return null;
  if (gate.needed) return { needed: true, text: `${addedBy(gate)} ${HOW_TO_APPROVE}` };
  if (!gate.approval) return null;
  // A task approved as the owner made it says where it came from in the approval itself.
  const added = gate.origin && gate.approval.how !== "own" ? `Added by ${originText(gate.origin)}. ` : "";
  return { needed: false, text: `${added}Approved ${approvalText(gate.approval)}`, at: gate.approval.at };
}
