import type { LostLink, ProjectMovePreview, ProjectMoveResult, RenumberedTask } from "./projectMoves.ts";
import type { TaskMovePreview, TaskMoveResult } from "./taskMoves.ts";

// What a move to another board says before and after it, on the page and at a terminal (docs/features/project-moves.md):
// a project's and single tasks'.

/** A row of a list: a task's number, what it is, and the one thing that differs from row to row. */
export interface FoldedRow {
  number?: string;
  title: string;
  detail?: string;
}

/** A line the server wrote, with the number of the task it starts with (`#12 Title`) apart. */
export function rowOf(line: string): FoldedRow {
  const [, number, title] = /^(#[A-Z]*\d+) (.+)$/s.exec(line) ?? [];
  return number && title ? { number, title } : { title: line };
}

export interface MoveNote {
  title: string;
  /** What it is about, behind the title; none where that says it all. */
  rows: FoldedRow[];
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const listed = (parts: Array<string | null>): string => {
  const shown = parts.filter((part): part is string => part !== null);
  if (shown.length <= 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/** "All 5", "Both". */
const allOf = (n: number): string => (n === 2 ? "Both" : `All ${n}`);

/** "It", "Both", "All 5", "2 of them": how many of the `moving` tasks a note is about. */
const someOf = (n: number, moving: number): string =>
  moving === 1 ? "It" : n === moving ? allOf(n) : `${n.toLocaleString()} of them`;

/**
 * Which tasks get another number, and why. `board`: the other board as a sentence names it, "“Personal”"; `moving`: how
 * many tasks go there.
 */
function renumberedNotes(renumbered: readonly RenumberedTask[], moving: number, board: string): MoveNote[] {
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

const lostLinkRow = (link: LostLink): FoldedRow => ({
  ...rowOf(`${link.task} ${linkVerb[link.kind]} ${link.other}`),
  detail: link.otherProject,
});

const takenBackNote = (tasks: readonly string[]): MoveNote => ({
  title: `${count(tasks.length, "task")} that machines hold ${tasks.length === 1 ? "is" : "are"} taken back first.`,
  rows: tasks.map(rowOf),
});

/** None when every image has its file. */
const missingImagesNotes = (missing: number): MoveNote[] =>
  missing === 0
    ? []
    : [
        {
          title: `${count(missing, "image")} ${missing === 1 ? "has" : "have"} no file here, and ${missing === 1 ? "moves" : "move"} without one.`,
          rows: [],
        },
      ];

// --- A project ---

/**
 * "12 tasks and 1 epic (2 archived), 3 images and 1 recurring task", with what there is. The server counts epics,
 * archived tasks and those in the trash among the tasks.
 */
export function projectMovesLine({ counts }: Pick<ProjectMovePreview, "counts">): string {
  const aside = listed([
    counts.archived ? `${counts.archived} archived` : null,
    counts.deleted ? `${counts.deleted} in the trash` : null,
  ]);
  const work = `${listed([
    count(counts.tasks - counts.epics, "task"),
    counts.epics ? count(counts.epics, "epic") : null,
  ])}${aside ? ` (${aside})` : ""}`;
  return listed([
    work,
    counts.images ? count(counts.images, "image") : null,
    counts.recurring ? count(counts.recurring, "recurring task") : null,
  ]);
}

/** Why a project there may be this one, for the question. */
export const existingWhy = (why: NonNullable<ProjectMovePreview["existing"]>["why"]): string =>
  ({
    id: "is this project",
    repository: "has the same repository",
  })[why];

/** What else the move does, each with how many and what it is about; empty parts are left out. */
export function projectMoveNotes(preview: ProjectMovePreview): MoveNote[] {
  const board = preview.to ? `“${preview.to.name}”` : "the new board";
  const Board = preview.to ? board : "The new board";
  const notes: MoveNote[] = [
    ...renumberedNotes(preview.renumbered, preview.counts.tasks, board),
    {
      title: `${count(preview.lostLinks.length, "link")} to tasks of other projects ${preview.lostLinks.length === 1 ? "is" : "are"} dropped.`,
      rows: preview.lostLinks.map(lostLinkRow),
    },
    {
      title: `${count(preview.sailFlagsOff.length, "task")} ${preview.sailFlagsOff.length === 1 ? "loses its" : "lose their"} Sail flag, with a blocker that isn't done.`,
      rows: preview.sailFlagsOff.map(rowOf),
    },
    takenBackNote(preview.takenBack),
    {
      title: `${Board} is given ${count(preview.copied.labels.length, "label colour")} it doesn't have.`,
      rows: preview.copied.labels.map((title) => ({ title })),
    },
  ];
  const shown = notes.filter((note) => note.rows.length > 0);
  const { recurring, switches } = preview.switchedOff;
  if (recurring + switches > 0) {
    const off = listed([
      recurring ? count(recurring, "recurring task") : null,
      switches ? count(switches, "Sail switch", "Sail switches") : null,
    ]);
    const one = recurring + switches === 1;
    shown.push({ title: `${off} ${one ? "is" : "are"} off there until you turn ${one ? "it" : "them"} on.`, rows: [] });
  }
  return [...shown, ...missingImagesNotes(preview.missingImages)];
}

/** "Moved 12 tasks to "Personal"; 2 got new numbers." */
export function projectMovedLine(result: ProjectMoveResult): string {
  const renumbered = result.renumbered
    ? `; ${count(result.renumbered, "task")} got ${result.renumbered === 1 ? "a new number" : "new numbers"}`
    : "";
  const missing = result.images.missing ? ` ${count(result.images.missing, "image")} had no file to copy.` : "";
  return `Moved ${count(result.tasks, "task")} to “${result.board.name}”${renumbered}.${missing}`;
}

/** Each machine's folder for the project: chosen again on the other board, or why not. Null when none had one. */
export function foldersLeft({ folders }: Pick<ProjectMoveResult, "folders">): MoveNote | null {
  if (folders.length === 0) return null;
  const left = folders.filter(({ done }) => !done).length;
  // Chosen there, but with something to know: the machine couldn't forget the old board, say.
  const noted = folders.filter(({ done, note }) => done && note !== null).length;
  const look = `${noted === 1 ? "needs" : "need"} a look`;
  const rank = ({ done, note }: (typeof folders)[number]) => (done ? (note === null ? 2 : 1) : 0);
  return {
    title:
      left === 0
        ? noted === 0
          ? `Its folder is chosen there too, on ${count(folders.length, "machine")}.`
          : `Its folder is chosen there too, but ${count(noted, "machine")} ${look}.`
        : `Its folder has to be chosen again on ${left === folders.length ? count(left, "machine") : `${left} of ${folders.length} machines`}${noted === 0 ? "" : `, and ${noted} more ${look}`}.`,
    // Those left to do first, then those to look at.
    rows: folders
      .toSorted((a, b) => rank(a) - rank(b))
      .map(({ machine, done, note }) => ({
        title: `${machine}: ${done ? `the folder is chosen there too.${note ? ` ${note}` : ""}` : (note ?? "choose its folder again there.")}`,
      })),
  };
}

// --- Single tasks ---

/** "Moves 3 tasks and 2 images" */
export const taskMovesLine = (preview: Pick<TaskMovePreview, "tasks" | "images">): string =>
  listed([count(preview.tasks.length, "task"), preview.images ? count(preview.images, "image") : null]);

/** What the owner approved was for the project it was in, so every task that moves needs a yes again. */
export const approvalLine = (tasks: number): string =>
  tasks === 1
    ? "No agent starts on it there until you approve it again."
    : "No agent starts on them there until you approve them again.";

/** What the move changes about the tasks and those that stay, each with how many; empty parts are left out. */
export function taskMoveNotes(preview: TaskMovePreview): MoveNote[] {
  const board = preview.to ? `“${preview.to.name}”` : "the other board";
  const epics = preview.lostLinks.filter((link) => link.kind === "epic");
  const links = preview.lostLinks.filter((link) => link.kind !== "epic");
  const notes: MoveNote[] = [
    ...renumberedNotes(preview.renumbered, preview.tasks.length, board),
    {
      title: `${count(epics.length, "task")} ${epics.length === 1 ? "leaves its epic" : "leave their epics"}, which ${epics.length === 1 ? "stays" : "stay"} here.`,
      rows: epics.map(lostLinkRow),
    },
    {
      title:
        links.length === 1
          ? "1 link to a task that stays is dropped."
          : `${links.length} links to tasks that stay are dropped.`,
      rows: links.map(lostLinkRow),
    },
    {
      title: `${count(preview.sailOff.length, "task")} ${preview.sailOff.length === 1 ? "loses its" : "lose their"} Sail flag.`,
      rows: preview.sailOff.map(rowOf),
    },
    {
      title: `${count(preview.sailFlagsOff.length, "task")} that ${preview.sailFlagsOff.length === 1 ? "stays loses its" : "stay lose their"} Sail flag, with a blocker that isn't done.`,
      rows: preview.sailFlagsOff.map(rowOf),
    },
    {
      title: `${count(preview.branchesCleared.length, "task")} ${preview.branchesCleared.length === 1 ? "loses its" : "lose their"} target branch, as the project there isn't of the same repository.`,
      rows: preview.branchesCleared.map(({ task, branch }) => ({ ...rowOf(task), detail: branch })),
    },
    {
      title: `${count(preview.machinesCleared.length, "task")} can't run on ${preview.machinesCleared.length === 1 ? "its" : "their"} machine there, and ${preview.machinesCleared.length === 1 ? "follows the project's choice" : "follow their project's choice"}.`,
      rows: preview.machinesCleared.map(rowOf),
    },
    takenBackNote(preview.takenBack),
  ];
  return [...notes.filter((note) => note.rows.length > 0), ...missingImagesNotes(preview.missingImages)];
}

/** "#12 is #57 on “Personal”." for one, "Moved 3 tasks to “Personal”." for several, with images that had no file. */
export function tasksMovedLine({ board, tasks, images }: TaskMoveResult): string {
  const [only] = tasks;
  const moved =
    tasks.length === 1 && only
      ? only.from === only.to
        ? `${only.to} is on “${board.name}” now, with the same number.`
        : `${only.from} is ${only.to} on “${board.name}” now.`
      : `Moved ${count(tasks.length, "task")} to “${board.name}”.`;
  return images.missing ? `${moved} ${count(images.missing, "image")} had no file to copy.` : moved;
}

/** Each task's number there, those with a new one first; null for one task, which the line above says. */
export function movedNumbers({ tasks }: Pick<TaskMoveResult, "tasks">): MoveNote | null {
  if (tasks.length < 2) return null;
  const changed = tasks.filter((t) => t.from !== t.to);
  return {
    title:
      changed.length === 0
        ? "All of them kept their numbers."
        : changed.length === tasks.length
          ? `${allOf(tasks.length)} got new numbers.`
          : `${changed.length} of them got ${changed.length === 1 ? "a new number" : "new numbers"}.`,
    rows: [...changed, ...tasks.filter((t) => t.from === t.to)].map((t) => ({
      number: t.from === t.to ? t.to : `${t.from} → ${t.to}`,
      title: t.title,
    })),
  };
}
