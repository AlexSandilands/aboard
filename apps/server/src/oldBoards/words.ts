import {
  broughtBoardLine,
  heldNoteLine,
  migrationProjectLine,
  oldWorktreeWork,
  type BroughtBoards,
} from "@repo/contracts";

// What a terminal says of boards that come or came in (docs/features/board-moves.md).

/** What boards that come from elsewhere leave to do by hand. */
export function leftToDoLines({
  machines,
  worktrees,
  backups,
}: Pick<BroughtBoards, "machines" | "worktrees" | "backups">): string[] {
  const lines: string[] = [];
  if (machines.length > 0) {
    lines.push(
      "",
      "Machines aren't contacted. Each joins Cortex again: run on it, with a code from Cortex's Add machine:",
    );
    for (const machine of machines) lines.push(`  ${machine.name}: ${machine.command}`);
  }
  if (worktrees.length > 0) {
    lines.push("", "Work not committed or not pushed in Sail's worktrees and clones stays where it is:");
    for (const tree of worktrees) lines.push(`  ${tree.path} (${oldWorktreeWork(tree)})`);
  }
  if (backups.length > 0) {
    lines.push("", `Its backup to GitHub (${backups.join(", ")}) doesn't come: connect one on Cortex.`);
  }
  return lines;
}

/** The boards that are here now, each with its id and what it left to do. */
export const broughtLines = (brought: BroughtBoards): string[] => [
  `Added ${brought.boards.length === 1 ? "1 board" : `${brought.boards.length} boards`}:`,
  ...brought.boards.flatMap((board) => [
    `  ${broughtBoardLine(board)} (${board.id})`,
    ...board.projects
      .filter(({ fate }) => fate === "combined")
      .map((project) => `    ${migrationProjectLine(project)}`),
    ...board.folders.map((line) => `    ${line}`),
    ...board.held.map((note) => `    ${heldNoteLine(note)}`),
  ]),
  ...leftToDoLines(brought),
];
