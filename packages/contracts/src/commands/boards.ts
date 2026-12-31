import { z } from "zod";
import { BoardName } from "../boards.ts";
import { command, type CommandFlag } from "./define.ts";
import { TASK_MOVE_MAX } from "../moves/taskMoves.ts";
import { boardRefField, projectRefField, taskField, typedTask } from "./fields.ts";

const name = BoardName.describe("The board's name.");

/** What moves and where it goes, for the move and its preview. */
const moveInput = {
  to: boardRefField.optional().describe("The board they go to, by name or id."),
  newBoard: BoardName.optional().describe("Make a board of this name for the project, in place of --to."),
  projectId: projectRefField.optional().describe("The project to move, whole: by its name, repository or id."),
  tasks: z
    .array(taskField)
    .min(1)
    .max(TASK_MOVE_MAX)
    .optional()
    .describe("The tasks to move without their project, by their numbers."),
  into: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("The project on that board to put the tasks into, by its name, repository or id."),
};
const moveFlags = {
  to: { value: "board" },
  newBoard: { value: "name" },
  projectId: { name: "project", value: "project" },
  tasks: { name: "task", value: "task", about: `A task to move without its project. ${typedTask} Repeat it for more.` },
  into: { value: "project" },
} as const satisfies Record<string, CommandFlag>;

export const BOARD_COMMANDS = [
  command({
    name: "boards list",
    group: "boards",
    summary: "List the boards, archived ones too",
    mcp: {
      name: "list_boards",
      title: "The boards of this server",
      description: () =>
        "The user's boards on this server, archived ones too, each with its id, the one you are on, and where one that " +
        "moved to another server went. Each board has its own projects and task numbers. You need it only when a result " +
        "asks you to pass board, or the user names a board: pass its name or id as `board` to the tools that take it. " +
        "Only the user renames, archives or deletes a board.",
      agents: true,
      apps: true,
      only: "severalBoards",
    },
  }),
  command({
    name: "boards show",
    group: "boards",
    summary: "Show one board: its address, tasks and when it was last used",
    input: { board: boardRefField },
    positionals: ["board"],
  }),
  command({
    name: "boards create",
    group: "boards",
    summary: "Make a new, empty board",
    keywords: ["add", "new"],
    examples: [{ run: 'boards create "Home"', does: "Make a board called Home" }],
    input: { name },
    positionals: ["name"],
    changes: true,
    mcp: {
      name: "create_board",
      title: "Make a board",
      description: () =>
        "Make a new, empty board on the server, when the user asks for one. Pass its name or id as `board` to put tasks on it. Only the user renames, archives or deletes a board.",
      agents: false,
      apps: true,
    },
  }),
  command({
    name: "boards rename",
    group: "boards",
    summary: "Give a board another name",
    details: "The addresses of its pages change with the name. Links to it by its id keep working.",
    input: { board: boardRefField, name: name.describe("Its new name.") },
    positionals: ["board", "name"],
    changes: true,
  }),
  command({
    name: "boards archive",
    group: "boards",
    summary: "Make a board read-only and stop what it runs",
    details: "Nothing is deleted. `boards restore` makes it run again.",
    keywords: ["close", "hide", "stop"],
    input: { board: boardRefField },
    positionals: ["board"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "boards restore",
    group: "boards",
    summary: "Make an archived board run again",
    details:
      "Also tries again to open a board that couldn't be opened. To get a deleted board back, use `backup bring-back`.",
    keywords: ["unarchive", "open"],
    input: { board: boardRefField },
    positionals: ["board"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "boards delete",
    group: "boards",
    summary: "Delete an archived board and everything on it, for good",
    details: "Only an archived board can be deleted. Its last backup stays where backups are kept.",
    keywords: ["remove"],
    input: { board: boardRefField },
    positionals: ["board"],
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "boards move preview",
    group: "boards",
    summary: "Show what moving a project or tasks to another board would do",
    details: "Takes what `boards move` takes, and changes nothing.",
    keywords: ["check", "plan"],
    examples: [
      { run: "boards move preview --project App --to Personal", does: "What moves, and what stands in the way" },
    ],
    input: moveInput,
    flags: moveFlags,
    board: "one",
  }),
  command({
    name: "boards move",
    group: "boards",
    summary: "Move a project, or single tasks, to another board",
    details:
      "A project goes whole, with its tasks and their history, to another board or to a new one. Tasks go into a project the other board has: the same one where there is one, else the one --into names. They need approving again there. Old numbers and links lead to where each task is now. `boards move preview` shows what it would do.",
    keywords: ["transfer", "split", "project", "task"],
    examples: [
      { run: "boards move --project App --to Personal", does: "The project App with all its tasks" },
      { run: 'boards move --project App --new-board "Side projects"', does: "The same, to a board made for it" },
      {
        run: "boards move --task 12 --task 15 --to Personal --into Home",
        does: "Two tasks, into the project Home there",
      },
    ],
    input: moveInput,
    flags: moveFlags,
    right: "agentAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "boards export",
    group: "boards",
    summary: "Save a board, or every board, to a file on this computer",
    details:
      "The file has the board's tasks, plans, images and history, so keep it as you would the board itself. It is saved in this folder unless --output says otherwise, and never over a file that is there. `boards import` adds it to a Cortex.",
    keywords: ["download", "copy", "file", "backup"],
    examples: [
      { run: "boards export Work", does: "Save the board Work in this folder" },
      { run: "boards export --all -o ~/backups", does: "Save every board in one file, in ~/backups" },
    ],
    input: {
      board: boardRefField.optional(),
      all: z.boolean().optional().describe("Every board, archived ones too."),
      output: z
        .string()
        .optional()
        .describe("The file to save to, or the folder. Its own name in this folder unless set."),
    },
    positionals: ["board"],
    flags: { output: { short: "o", value: "file", saveTo: "download" } },
    right: "agentAsks",
  }),
  command({
    name: "boards import",
    group: "boards",
    summary: "Add the boards of a file to this Cortex",
    details:
      "Takes a file from `boards export`, or one downloaded from the Boards page. Its boards are added beside the ones here, with their history. Sail is paused when it is on, here or for one of them.",
    keywords: ["upload", "add", "restore", "file"],
    examples: [{ run: "boards import work.boards", does: "Add the boards in that file" }],
    input: { file: z.string().trim().min(1).max(1000).describe("The board file on this computer.") },
    positionals: ["file"],
    flags: { file: { upload: true } },
    right: "alwaysAsks",
    changes: true,
  }),
] as const;
