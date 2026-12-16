import {
  isMigrationOver,
  type BoardMoveRefusal,
  type MigrationBoard,
  type MigrationPreview,
  type MigrationView,
} from "@repo/contracts";
import type { cortexAddress } from "./moveBoard.logic";

// The migration screen's words and choices (docs/features/board-moves.md#migrating-into-cortex). Pure, so they're
// tested; the lines the terminal prints too are in contracts.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What stops a board from moving. Held tasks don't: the migration takes them back first. */
export const blocking = (board: Pick<MigrationBoard, "refusals">): BoardMoveRefusal[] =>
  board.refusals.filter((refusal) => refusal.kind !== "held");

/** "12 tasks in 3 projects, 4 images, 20 Sail runs, 5 notifications". */
export function boardCounts({ counts }: Pick<MigrationBoard, "counts">): string {
  const more = [
    counts.images > 0 ? plural(counts.images, "image") : null,
    counts.sailRuns > 0 ? plural(counts.sailRuns, "Sail run") : null,
    counts.notifications > 0 ? plural(counts.notifications, "notification") : null,
  ].filter(Boolean);
  return [`${plural(counts.tasks, "task")} in ${plural(counts.projects, "project")}`, ...more].join(", ");
}

/** Whether the migration can start: a board to move, an address, and nothing in the way. */
export function canStartMigration(
  preview: Pick<MigrationPreview, "boards"> | undefined,
  address: ReturnType<typeof cortexAddress>,
): boolean {
  return (
    preview !== undefined &&
    preview.boards.length > 0 &&
    preview.boards.every((board) => blocking(board).length === 0) &&
    "url" in address
  );
}

export interface MigrationActions {
  openCortex: boolean;
  retry: boolean;
  cancel: boolean;
  machinesAgain: boolean;
  removeOld: boolean;
  dismiss: boolean;
}

/** What the owner can do with the migration now. A board being put on Cortex's list can only finish. */
export function migrationActions(
  migration: Pick<MigrationView, "stage" | "boards" | "machines" | "oldBoards">,
): MigrationActions {
  const going = migration.boards.find((b) => b.stage !== "done" && b.stage !== "failed" && b.stage !== "cancelled");
  const done = migration.stage === "done";
  return {
    openCortex: migration.stage === "allowing",
    retry: migration.stage === "moving" && going?.stage === "waiting",
    cancel:
      migration.stage === "allowing" ||
      (migration.stage === "moving" && going?.stage !== "committing" && going?.stage !== "finishing"),
    machinesAgain: done && migration.machines.some((m) => m.state === "unreached" || m.state === "refused"),
    // Boards that moved before a failure, or in an earlier migration, leave old copies all the same.
    removeOld: isMigrationOver(migration.stage) && migration.oldBoards.length > 0,
    dismiss: isMigrationOver(migration.stage),
  };
}

/** How far the migration is, for a progress bar: boards on Cortex, and the part copied of the one moving. */
export function migrationFraction(migration: Pick<MigrationView, "stage" | "boards" | "boardNames">): number | null {
  if (migration.stage === "done" || migration.stage === "machines") return 1;
  if (migration.stage !== "moving" || migration.boardNames.length === 0) return null;
  const done = migration.boards.filter((b) => b.stage === "done").length;
  const going = migration.boards.find((b) => b.stage === "copying");
  const part = going?.progress && going.progress.total > 0 ? going.progress.done / going.progress.total : 0;
  return Math.min(1, (done + part) / migration.boardNames.length);
}
