import type { BoardList, ListedBoard, LostLink, RenumberedTask } from "@repo/contracts";
import { rowOf, type FoldedRow } from "~/components/settings/shell/foldedList.logic";

/*
 * What a project's move to another board and single tasks' say alike (docs/features/project-moves.md): where they can go,
 * and the lines both previews have.
 */

/** The boards something can move to: the server's other open boards, oldest first. */
export const moveTargets = ({ boards, current }: Pick<BoardList, "boards" | "current">): ListedBoard[] =>
  boards.filter((board) => board.id !== current && board.state === "open" && board.error === null);

export interface MoveNote {
  title: string;
  /** What it is about, behind the title; none where that says it all. */
  rows: FoldedRow[];
}

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const listed = (parts: Array<string | null>): string => {
  const shown = parts.filter((part): part is string => part !== null);
  if (shown.length <= 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/** "All 5", "Both". */
export const allOf = (n: number): string => (n === 2 ? "Both" : `All ${n}`);

/** "It", "Both", "All 5", "2 of them": how many of the `moving` tasks a note is about. */
const someOf = (n: number, moving: number): string =>
  moving === 1 ? "It" : n === moving ? allOf(n) : `${n.toLocaleString()} of them`;

/**
 * Which tasks get another number, and why. `board`: the other board as a sentence names it, "“Personal”"; `moving`: how
 * many tasks go there.
 */
export function renumberedNotes(renumbered: readonly RenumberedTask[], moving: number, board: string): MoveNote[] {
  const rows = (tasks: readonly RenumberedTask[]) =>
    tasks.map((task) => ({ number: `${task.from} → ${task.to}`, title: task.title }));
  const back = renumbered.filter((task) => task.back);
  const taken = renumbered.filter((task) => !task.back);
  return [
    {
      title:
        taken.length === 1
          ? `${someOf(1, moving)} gets a new number: ${board} has used its number already.`
          : `${someOf(taken.length, moving)} get new numbers: ${board} has used theirs already.`,
      rows: rows(taken),
    },
    {
      title:
        back.length === 1
          ? `${someOf(1, moving)} gets back the number it had on ${board}.`
          : `${someOf(back.length, moving)} get back the numbers they had on ${board}.`,
      rows: rows(back),
    },
  ];
}

const linkVerb: Record<LostLink["kind"], string> = {
  blocks: "blocks",
  "blocked-by": "is blocked by",
  "closed-by": "is closed by",
  closes: "closes",
  epic: "is in the epic",
};

export const lostLinkRow = (link: LostLink): FoldedRow => ({
  ...rowOf(`${link.task} ${linkVerb[link.kind]} ${link.other}`),
  detail: link.otherProject,
});

export const takenBackNote = (tasks: readonly string[]): MoveNote => ({
  title: `${count(tasks.length, "task")} that machines hold ${tasks.length === 1 ? "is" : "are"} taken back first.`,
  rows: tasks.map(rowOf),
});

/** None when every image has its file. */
export const missingImagesNotes = (missing: number): MoveNote[] =>
  missing === 0
    ? []
    : [
        {
          title: `${count(missing, "image")} ${missing === 1 ? "has" : "have"} no file here, and ${missing === 1 ? "moves" : "move"} without one.`,
          rows: [],
        },
      ];
