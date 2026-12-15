import { isMoveOver, type MoveDirection, type MovePreview, type MoveStage, type MoveView } from "@repo/contracts";

// The move screen's words and choices (docs/features/board-moves.md#the-move-screen). Pure, so they're tested.

/** What the Cortex address field holds, as an origin to send, or why it isn't one. */
export function cortexAddress(typed: string): { url: string } | { problem: string } {
  const text = typed.trim();
  if (!text) return { problem: "Enter your Cortex's address." };
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { problem: "That isn't an address." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { problem: "Use an https:// address." };
  return { url: parsed.origin };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "12 tasks in 3 projects, 4 images". */
export function previewCounts({ counts }: Pick<MovePreview, "counts">): string {
  const images = counts.images > 0 ? `, ${plural(counts.images, "image")}` : "";
  return `${plural(counts.tasks, "task")} in ${plural(counts.projects, "project")}${images}`;
}

const UNDER_WAY: Partial<Record<MoveStage, string>> = {
  checking: "Checking both sides",
  "backing-up": "Backing the board up",
  archiving: "Archiving the board that leaves",
  copying: "Copying",
  building: "Building the new board",
  committing: "Putting the new board on the list",
  finishing: "Finishing",
};

/** One line for where a move stands. */
export function stageLine(move: Pick<MoveView, "stage" | "direction" | "progress" | "error">): string {
  switch (move.stage) {
    case "allowing":
      return "Waiting for you to allow it on Cortex";
    case "waiting":
      return "Cortex can't be reached, so it is asked again, less often each time";
    case "done":
      return "Moved";
    case "failed":
      return "The move didn't finish";
    case "cancelled":
      return "Cancelled";
    case "copying":
      return move.progress && move.progress.total > 0
        ? `Copying, ${move.progress.done} of ${plural(move.progress.total, "part")}`
        : "Copying";
    default:
      return UNDER_WAY[move.stage] ?? move.stage;
  }
}

/** The fraction copied, for a progress bar; null while there is nothing to measure. */
export function moveFraction(move: Pick<MoveView, "stage" | "progress">): number | null {
  if (move.stage === "done") return 1;
  if (!move.progress || move.progress.total === 0) return null;
  return Math.min(1, move.progress.done / move.progress.total);
}

export interface MoveActions {
  retry: boolean;
  cancel: boolean;
  dismiss: boolean;
}

/** What the owner can do with a move now. Once the new board is being put on the list, it can only finish. */
export function moveActions(move: Pick<MoveView, "stage">): MoveActions {
  const over = isMoveOver(move.stage);
  return {
    retry: move.stage === "waiting",
    cancel: !over && move.stage !== "committing" && move.stage !== "finishing",
    dismiss: over,
  };
}

/** What happens to the copy that leaves, as the confirmation says it. */
export function oldCopyLine(direction: MoveDirection, deleteOld: boolean): string {
  const where = direction === "to-cortex" ? "here" : "on Cortex";
  return deleteOld
    ? `The board ${where} is deleted once the new one is checked, with its images, after its last backup if it has one.`
    : `The board ${where} stays, archived and read-only, and says where it went. You can delete it later.`;
}

/** What the result says became of the copy left behind. */
export function oldResult(move: Pick<MoveView, "direction" | "old" | "oldNote">): string | null {
  const where = move.direction === "to-cortex" ? "here" : "on Cortex";
  if (move.old === "deleted") return `The board ${where} was deleted.`;
  if (move.old === "archived") {
    return move.oldNote
      ? `The board ${where} is still archived: ${move.oldNote}`
      : `The board ${where} is archived and read-only.`;
  }
  return null;
}

/** Whether the move can start: an address, and nothing in the way on this side. */
export function canStart(
  preview: Pick<MovePreview, "refusals"> | undefined,
  address: ReturnType<typeof cortexAddress>,
  deleteConfirmed: boolean,
): boolean {
  return preview !== undefined && preview.refusals.length === 0 && "url" in address && deleteConfirmed;
}
