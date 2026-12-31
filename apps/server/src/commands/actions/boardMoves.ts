import {
  approvalLine,
  BoardId,
  existingWhy,
  foldersLeft,
  movedNumbers,
  nextHue,
  projectMovedLine,
  projectMoveNotes,
  projectMovesLine,
  taskMoveNotes,
  tasksMovedLine,
  taskMovesLine,
  type CommandArgs,
  type MoveNote,
  type ProjectMoveInput,
  type ProjectMovePreview,
  type ProjectMoveRefusal,
  type ProjectMoveResult,
  type TaskMovePreview,
  type TaskMoveRequest,
  type TaskMoveResult,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { projectNamed } from "../projects.ts";
import { lines } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { boardNamed, urlOf } from "./boards.ts";
import { serverOf } from "./server.ts";

// Moving a project or tasks to another board from a terminal (docs/features/project-moves.md). What stands in the way is
// the move's own to say (projectMoves/index.ts): asked before the yes, and again as it runs.

/** More than this is counted in a fact of the question, and listed in full below it: the yes is for all of it. */
const SHOWN = 8;

type MoveArgs = CommandArgs<"boards move">;

/** What was asked for, with every name settled, and what the move would do. */
type Planned =
  | { kind: "project"; input: ProjectMoveInput; preview: ProjectMovePreview }
  | { kind: "tasks"; input: TaskMoveRequest; preview: TaskMovePreview };

function planned({ to, newBoard, projectId, tasks, into }: MoveArgs, on: CommandOn): Planned {
  if ((projectId === undefined) === (tasks === undefined)) {
    throw new AppError("VALIDATION", "Say what moves: --project <project>, or --task <task> for each task");
  }
  if ((to === undefined) === (newBoard === undefined)) {
    throw new AppError("VALIDATION", "Say where it goes: --to <board>, or --new-board <name> for a project");
  }
  const server = serverOf(on);
  const moves = server.projectMoves();
  const board = to === undefined ? null : BoardId.parse(boardNamed(on, to).id);
  const projectThere = (): string | null => {
    if (into === undefined) return null;
    const there = server.boards.readable().find((b) => b.id === board);
    if (!there) throw new AppError("VALIDATION", "--into names a project of a board that is there and can be read");
    return projectNamed(there.ctx.services, into).id;
  };
  if (tasks) {
    if (board === null) throw new AppError("VALIDATION", "Tasks go into a project a board has: name it with --to");
    const taskIds = [...new Set(tasks.map((ref) => on.services.tasks.resolveId(ref)))];
    const chosen = projectThere();
    const plain = moves.previewTasks(server.boardId, { taskIds, board, into: {} });
    const input = {
      taskIds,
      board,
      into: chosen === null ? {} : Object.fromEntries(plain.projects.map((p) => [p.id, chosen])),
    };
    const preview = chosen === null ? plain : moves.previewTasks(server.boardId, input);
    return { kind: "tasks", input: { ...input, assigned: preview.assigned }, preview };
  }
  const ask = (chosen: string | null) => moves.preview(server.boardId, { projectId: projectId!, board, into: chosen });
  let chosen = projectThere();
  let preview = ask(chosen);
  // As the page does: a project there that the tasks can only go into needs no question.
  if (chosen === null && preview.existing?.required) {
    chosen = preview.existing.id;
    preview = ask(chosen);
  }
  const boards = server.boards.list();
  if (newBoard !== undefined && boards.some((b) => b.name.toLowerCase() === newBoard.toLowerCase())) {
    throw new AppError("CONFLICT", `There is a board called ${newBoard} already: move it there with --to`);
  }
  return {
    kind: "project",
    input: {
      projectId: projectId!,
      to: board === null ? { newBoard: { name: newBoard!, color: nextHue(boards.map((b) => b.color)) } } : { board },
      into: chosen,
    },
    preview,
  };
}

/** The projects whose tasks have none to go into there, which the owner has to choose. */
const unplaced = ({ projects }: TaskMovePreview) => projects.filter((p) => p.into === null);

function wayRefusals(plan: Planned): ProjectMoveRefusal[] {
  const { refusals } = plan.preview;
  if (plan.kind === "project" || refusals.length > 0 || unplaced(plan.preview).length === 0) return refusals;
  const { to, targets } = plan.preview;
  return [
    {
      kind: "into",
      message: `${to?.name} has no project that is the same. Name one there with --into, for the tasks of ${unplaced(
        plan.preview,
      )
        .map((p) => p.title)
        .join(", ")}. It has:`,
      items: targets.map((t) => t.title),
    },
  ];
}

const refusalLines = (refusals: readonly ProjectMoveRefusal[]): string[] =>
  refusals.flatMap(({ message, items }) => [message, ...items.map((item) => `  ${item}`)]);

const rowLine = ({ number, title, detail }: MoveNote["rows"][number]): string =>
  `${number ? `${number} ` : ""}${title}${detail ? ` (${detail})` : ""}`;
const notesOf = (plan: Planned): MoveNote[] =>
  plan.kind === "project" ? projectMoveNotes(plan.preview) : taskMoveNotes(plan.preview);
const noteLines = (notes: readonly MoveNote[]): string[] =>
  notes.flatMap(({ title, rows }) => [title, ...rows.map((row) => `  ${rowLine(row)}`)]);

/** What goes where, a line each. */
function wayLines(plan: Planned): string[] {
  if (plan.kind === "tasks") {
    return plan.preview.projects.flatMap((p) =>
      p.into ? [`${p.tasks} of ${p.title} ${p.tasks === 1 ? "goes" : "go"} into ${p.into.title} there.`] : [],
    );
  }
  const { existing } = plan.preview;
  if (!existing) return [];
  return [
    plan.input.into === existing.id
      ? `Its tasks go into ${existing.title} there, which ${existingWhy(existing.why)} and keeps its own name and settings.`
      : `${existing.title} there ${existingWhy(existing.why)}. They stay apart, unless you pass --into "${existing.title}".`,
  ];
}

const movesText = (plan: Planned): string =>
  plan.kind === "project" ? projectMovesLine(plan.preview) : taskMovesLine(plan.preview);
const toName = (plan: Planned): string =>
  plan.preview.to?.name ??
  (plan.kind === "project" && "newBoard" in plan.input.to ? `${plan.input.to.newBoard.name} (new)` : "that board");

type Moved = { kind: "project"; moved: ProjectMoveResult } | { kind: "tasks"; moved: TaskMoveResult };

export const boardMoveActions = [
  action("boards move preview", {
    run: (args, on) => {
      const plan = planned(args, on);
      return { ...plan, refusals: wayRefusals(plan) };
    },
    text: ({ refusals, ...plan }) =>
      lines(
        `Moves ${movesText(plan)} from ${plan.preview.from.name} to ${toName(plan)}.`,
        ...wayLines(plan),
        ...noteLines(notesOf(plan)),
        plan.kind === "tasks" && approvalLine(plan.preview.tasks.length),
        ...(refusals.length > 0 ? ["", "It can't move now:", ...refusalLines(refusals)] : []),
      ),
  }),

  action("boards move", {
    prepare: (args, on): Planned => {
      const plan = planned(args, on);
      const refusals = wayRefusals(plan);
      if (refusals.length > 0) throw new AppError("CONFLICT", refusalLines(refusals).join("\n"));
      return plan;
    },
    ask: (plan) => {
      const notes = notesOf(plan);
      const long = [
        ...(plan.kind === "tasks" ? [{ label: "Tasks", all: plan.preview.tasks }] : []),
        ...notes.map(({ title, rows }) => ({ label: title, all: rows.map(rowLine) })),
      ].filter(({ all }) => all.length > SHOWN);
      const what =
        plan.kind === "project"
          ? `the project “${plan.preview.project.title}”`
          : plan.preview.tasks.length === 1
            ? plan.preview.tasks[0]!
            : `${plan.preview.tasks.length} tasks`;
      return {
        title: `Move ${what} to ${plan.preview.to ? `“${toName(plan)}”` : "a new board"}?`,
        body:
          plan.kind === "project"
            ? "All its tasks go along with their history. Old numbers and links lead to where they are."
            : `Their project stays. ${approvalLine(plan.preview.tasks.length)}`,
        facts: [
          { label: "From", value: plan.preview.from.name },
          { label: "To", value: toName(plan) },
          { label: "Moves", value: movesText(plan) },
          ...(plan.kind === "tasks" && plan.preview.tasks.length > 1
            ? [{ label: "Tasks", value: some(plan.preview.tasks) }]
            : []),
          ...wayLines(plan).map((value) => ({ label: "Project there", value })),
          ...notes.map(({ title, rows }) => ({
            label: "Changes",
            value: rows.length > 0 ? `${title} ${some(rows.map(rowLine))}` : title,
          })),
        ],
        ...(long.length > 0
          ? { texts: long.map(({ label, all }) => ({ label, before: null, after: all.join("\n") })) }
          : {}),
        yes: plan.kind === "project" ? "Move project" : plan.preview.tasks.length === 1 ? "Move task" : "Move tasks",
      };
    },
    run: async (plan, on): Promise<Moved & { url: string }> => {
      const server = serverOf(on);
      const as = { actor: on.actor() };
      const done: Moved =
        plan.kind === "project"
          ? { kind: "project", moved: await server.projectMoves().move(server.boardId, plan.input, as) }
          : { kind: "tasks", moved: await server.projectMoves().moveTasks(server.boardId, plan.input, as) };
      return { ...done, url: urlOf(on, done.moved.board) };
    },
    text: (done) => {
      const [line, note] =
        done.kind === "project"
          ? [projectMovedLine(done.moved), foldersLeft(done.moved)]
          : [tasksMovedLine(done.moved), movedNumbers(done.moved)];
      return lines(line, ...noteLines(note ? [note] : []), done.url);
    },
  }),
];

const some = (all: readonly string[]): string =>
  all.length > SHOWN ? `${all.slice(0, SHOWN).join(", ")} and ${all.length - SHOWN} more` : all.join(", ");
