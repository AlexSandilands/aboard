import { z } from "zod";
import { command } from "./define.ts";
import { projectFlags } from "./fields.ts";
import { projectFields } from "./toolFields.ts";

/** Looking around: what is on the board, its projects and the machines. */
export const LOOK_COMMANDS = [
  command({
    name: "overview",
    group: "look",
    summary: "Show every project on the board, with its tasks by status and what needs you",
    keywords: ["board", "summary", "attention", "projects"],
    examples: [{ run: "overview --project Aboard", does: "With that project's open tasks" }],
    input: { ...projectFields },
    flags: { ...projectFlags, projectId: { ...projectFlags.projectId, about: "List this project's open tasks too." } },
    board: "one",
    mcp: {
      name: "board_overview",
      title: "Board overview",
      description: () =>
        "Cheap orientation call. Shows every project on the user's board with task counts per status " +
        "(Backlog, Planned, In Progress, Review, Done) and anything needing attention (blocked steps, failing PRs, " +
        "threads awaiting input), any of Sail's automations that paused itself in a project, plus the labels in use. Pass workspacePath (your cwd) to also list that project's open tasks. " +
        "Call this at the start of meaningful work.",
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "projects list",
    group: "look",
    summary: "List the board's projects, with their repositories and ids",
    keywords: ["repositories", "lanes"],
    board: "one",
    mcp: {
      name: "list_projects",
      title: "List projects",
      description: () => "Lists projects (swimlanes) on the board with their ids, workspace paths and repositories.",
      agents: true,
      apps: true,
    },
  }),
  command({
    name: "projects add",
    group: "look",
    summary: "Add a repository to the board as a project",
    details: "Without an address, it is the repository of the folder you are in.",
    keywords: ["new", "create", "repository", "lane"],
    examples: [
      { run: "projects add", does: "Add this folder's repository" },
      { run: 'projects add github.com/owner/repo --name "My app"', does: "Add another one, by its address" },
    ],
    input: {
      repository: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .optional()
        .describe("Its address: `github.com/owner/repo`, or its git remote."),
      title: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("What the board calls it. The repository's name unless set."),
    },
    positionals: ["repository"],
    flags: { repository: { value: "repository", folder: true }, title: { name: "name", value: "name" } },
    changes: true,
    board: "one",
  }),
  command({
    name: "machines list",
    group: "machines",
    summary: "List the machines tasks run on, and whether each can take work now",
    keywords: ["runner", "computer", "online", "fleet"],
    input: { ...projectFields },
    flags: {
      ...projectFlags,
      projectId: { ...projectFlags.projectId, about: "Whether they can take this project's tasks." },
    },
    board: "one",
    mcp: {
      name: "list_machines",
      title: "List the machines tasks can run on",
      description: () =>
        "List the machines connected to the board: whether each is online and ready to start tasks, and if not, why " +
        "(offline, needs an update, the project isn't set up there, no agent signed in), with the user's note on it. " +
        "One that is ready may still say that T3 Code threads can't start there, and why: its work then runs without " +
        "one. " +
        "Pass workspacePath, repository or projectId to check them for that project and see its default machine. Use " +
        "it to answer the user about their machines, or to ask them where a task should run; the choice is theirs, " +
        "so never pick a machine from this list yourself. Ready says nothing of how busy a machine is: it starts " +
        "its tasks as it has room.",
      agents: true,
      apps: true,
    },
  }),
] as const;
