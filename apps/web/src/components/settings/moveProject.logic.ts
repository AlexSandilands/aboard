import type {
  BoardList,
  CreateBoardInput,
  ListedBoard,
  ProjectMovePreview,
  ProjectMoveRefusal,
  ProjectMoveResult,
  ProjectMoveTo,
} from "@repo/contracts";

/*
 * Moving a project to another board of the server (docs/features/project-moves.md): which boards it can go to, what the
 * preview says, and what the move did.
 */

/** "new": a board made for it. */
export type MoveTarget = { kind: "board"; id: string } | { kind: "new" };

/** The boards a project can go to: the server's other open boards, oldest first. */
export const moveTargets = ({ boards, current }: Pick<BoardList, "boards" | "current">): ListedBoard[] =>
  boards.filter((board) => board.id !== current && board.state === "open" && board.error === null);

/** Only whoever may make and change boards moves projects between them. */
export const canMoveProject = (list: Pick<BoardList, "canManage"> | undefined, isGeneral: boolean): boolean =>
  !!list?.canManage && !isGeneral;

/** The first board to offer: `chosen` when it can take the project, else another board when there is one, else a new one. */
export const firstTarget = (list: Pick<BoardList, "boards" | "current">, chosen?: string): MoveTarget => {
  const targets = moveTargets(list);
  const board = targets.find((b) => b.id === chosen) ?? targets[0];
  return board ? { kind: "board", id: board.id } : { kind: "new" };
};

/** What the preview asks the server: null for a new board. */
export const previewBoard = (target: MoveTarget): string | null => (target.kind === "board" ? target.id : null);

export const moveTo = (target: MoveTarget, newBoard: CreateBoardInput): ProjectMoveTo =>
  target.kind === "board" ? { board: target.id } : { newBoard: { name: newBoard.name.trim(), color: newBoard.color } };

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const listed = (parts: Array<string | null>): string => {
  const shown = parts.filter((part): part is string => part !== null);
  if (shown.length <= 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/**
 * "12 tasks and 1 epic (2 archived), 3 images and 1 recurring task", with what there is. The server counts epics,
 * archived tasks and those in the trash among the tasks.
 */
export function movesLine({ counts }: Pick<ProjectMovePreview, "counts">): string {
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
    counts.templates ? count(counts.templates, "template") : null,
    counts.recurring ? count(counts.recurring, "recurring task") : null,
  ]);
}

/** Why a project there may be this one, for the question. */
export const existingWhy = (why: NonNullable<ProjectMovePreview["existing"]>["why"]): string =>
  ({
    id: "is this project",
    folder: "has the same folder",
    repository: "has the same repository",
  })[why];

/**
 * The refusals to show. The one about a project there that is this one is asked as a question instead, unless the
 * owner already answered it.
 */
export const shownRefusals = (preview: ProjectMovePreview, into: string | null): ProjectMoveRefusal[] =>
  preview.refusals.filter((refusal) => refusal.kind !== "into" || into !== null || !preview.existing);

/** A project there the tasks can only go into is chosen for the owner, who is told so. */
export const requiredInto = (preview: ProjectMovePreview | undefined): string | null =>
  preview?.existing?.required ? preview.existing.id : null;

export interface PreviewNote {
  title: string;
  items: string[];
}

/** What else the move does, each with what it is about; empty parts are left out. */
export function previewNotes(preview: ProjectMovePreview): PreviewNote[] {
  const board = preview.to ? `“${preview.to.name}”` : "the new board";
  const Board = preview.to ? board : "The new board";
  const notes: PreviewNote[] = [
    {
      title:
        preview.renumbered.length === 1
          ? `1 of them gets a new number: ${board} has used its number already.`
          : `${preview.renumbered.length} of them get new numbers: ${board} has used theirs already.`,
      items: preview.renumbered.map((task) => `${task.from} ${task.title} → ${task.to}`),
    },
    {
      title: `${count(preview.lostLinks.length, "link")} to tasks of other projects ${preview.lostLinks.length === 1 ? "is" : "are"} dropped.`,
      items: preview.lostLinks.map(
        (link) => `${link.task} ${linkVerb[link.kind]} ${link.other} (${link.otherProject})`,
      ),
    },
    {
      title: `${count(preview.sailFlagsOff.length, "task")} ${preview.sailFlagsOff.length === 1 ? "loses its" : "lose their"} Sail flag, with a blocker that isn't done.`,
      items: preview.sailFlagsOff,
    },
    {
      title: `${count(preview.takenBack.length, "task")} that machines hold ${preview.takenBack.length === 1 ? "is" : "are"} taken back first.`,
      items: preview.takenBack,
    },
    {
      title: `${Board} is given what it doesn't have.`,
      items: [
        ...(preview.copied.labels.length ? [`Label colours: ${preview.copied.labels.join(", ")}`] : []),
        ...(preview.copied.templates.length ? [`Templates: ${preview.copied.templates.join(", ")}`] : []),
        ...(preview.copied.automations.length
          ? [`Automations, in Preview: ${preview.copied.automations.join(", ")}`]
          : []),
      ],
    },
    {
      title: `Switched off there until you turn ${preview.switchedOff.recurring + preview.switchedOff.switches === 1 ? "it" : "them"} on.`,
      items: [
        ...(preview.switchedOff.recurring ? [count(preview.switchedOff.recurring, "recurring task")] : []),
        ...(preview.switchedOff.switches ? [count(preview.switchedOff.switches, "Sail switch", "Sail switches")] : []),
      ],
    },
    {
      title: `${Board} doesn't have these, so its defaults are used.`,
      items: preview.fallbacks,
    },
  ];
  const shown = notes.filter((note) => note.items.length > 0);
  if (preview.missingImages > 0) {
    const one = preview.missingImages === 1;
    shown.push({
      title: `${count(preview.missingImages, "image")} ${one ? "has" : "have"} no file here, and ${one ? "moves" : "move"} without one.`,
      items: [],
    });
  }
  return shown;
}

const linkVerb: Record<ProjectMovePreview["lostLinks"][number]["kind"], string> = {
  blocks: "blocks",
  "blocked-by": "is blocked by",
  "closed-by": "is closed by",
  closes: "closes",
};

/** "Moved 12 tasks to "Personal"; 2 got new numbers." */
export function resultLine(result: ProjectMoveResult): string {
  const renumbered = result.renumbered
    ? `; ${count(result.renumbered, "task")} got ${result.renumbered === 1 ? "a new number" : "new numbers"}`
    : "";
  const missing = result.images.missing ? ` ${count(result.images.missing, "image")} had no file to copy.` : "";
  return `Moved ${count(result.tasks, "task")} to “${result.board.name}”${renumbered}.${missing}`;
}

/** Each machine's folder for the project: chosen again on the other board, or why not. */
export const folderLines = (result: ProjectMoveResult): string[] =>
  result.folders.map(({ machine, done, note }) =>
    done
      ? `${machine}: the folder is chosen there too.${note ? ` ${note}` : ""}`
      : `${machine}: ${note ?? "choose its folder again there."}`,
  );
