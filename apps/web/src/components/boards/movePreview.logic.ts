import type { BoardList, ListedBoard } from "@repo/contracts";

/*
 * What a project's move to another board and single tasks' have in common (docs/features/project-moves.md): where they can
 * go. What both previews say is in contracts (`moves/moveWords.ts`), as a terminal says it too.
 */

/** The boards something can move to: the server's other open boards, oldest first. */
export const moveTargets = ({ boards, current }: Pick<BoardList, "boards" | "current">): ListedBoard[] =>
  boards.filter((board) => board.id !== current && board.state === "open" && board.error === null);
