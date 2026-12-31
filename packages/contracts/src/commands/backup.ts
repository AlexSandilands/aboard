import { z } from "zod";
import { BackupTaskNumber, DeployKeyInput } from "../backup.ts";
import { command } from "./define.ts";

const source = z
  .string()
  .min(1)
  .max(200)
  .describe("The backed up board: its folder in the backup, or its name. `backup boards` lists them.");
const commit = z
  .string()
  .regex(/^[0-9a-f]{7,64}$/i, "A commit is letters a to f and digits, as `backup history` lists it")
  .optional()
  .describe("Which backup of it, as `backup history` lists them. The latest unless set.");
const replaceStarter = z
  .boolean()
  .optional()
  .describe("Take the place of the empty board Cortex started with, and of its settings.");
const repository = DeployKeyInput.shape.repository;
/** A number as it is typed: `42`, `#42`, or `E7` for one a machine numbered. */
const taskNumber = z
  .string()
  .regex(/^#?(?:\d+|[A-Za-z][A-Za-z0-9]{0,2}\d+)$/, "A task's number, such as 42")
  .describe("A task's number in the backup.");

/** What `RestoreTasksInput` takes for a number as it was typed. */
export function backupTaskNumber(typed: string): BackupTaskNumber {
  const number = typed.replace(/^#/, "").toUpperCase();
  return BackupTaskNumber.parse(/^\d+$/.test(number) ? Number(number) : number);
}

export const BACKUP_COMMANDS = [
  command({
    name: "backup status",
    group: "backup",
    summary: "Show where boards are backed up, when they last were, and what is wrong",
    mcp: {
      name: "backup_status",
      title: "How the backups are",
      description: () =>
        "Where the user's boards are backed up, when they last were, and what is wrong if something is.",
      agents: false,
      apps: true,
    },
  }),
  command({
    name: "backup run",
    group: "backup",
    summary: "Back up every board now",
    keywords: ["now", "save"],
    changes: true,
    mcp: {
      name: "run_backup",
      title: "Back up every board now",
      description: () =>
        "Back up every board now, instead of waiting for the next one by itself. Answers once it is done, which can take a minute.",
      agents: false,
      apps: true,
    },
  }),
  command({
    name: "backup boards",
    group: "backup",
    summary: "List the boards in the backup, deleted ones too",
  }),
  command({
    name: "backup history",
    group: "backup",
    summary: "List the backups of a board, newest first",
    input: {
      board: source,
      before: z.string().min(1).max(64).optional().describe("Only those before this one, for the next page."),
    },
    positionals: ["board"],
    flags: { before: { value: "commit" } },
  }),
  command({
    name: "backup diff",
    group: "backup",
    summary: "Show which tasks in a backup are gone from the board, or changed since",
    keywords: ["compare", "missing", "lost"],
    input: { board: source, commit },
    positionals: ["board"],
    flags: { commit: { value: "commit" } },
  }),
  command({
    name: "backup restore",
    group: "backup",
    summary: "Put a board back as a backup has it, or only some of its tasks",
    details:
      "Without `--task`, the whole board becomes what the backup has, and a copy of it as it was is kept on the server. With `--task`, only those tasks are put back, in place of what the board has of them. Look at `backup diff` first.",
    keywords: ["undo", "recover", "rollback"],
    examples: [
      { run: "backup restore main --task 42 --task 43", does: "Put two tasks back from the latest backup" },
      { run: "backup restore main --commit 1a2b3c4", does: "Put the whole board back as it was then" },
    ],
    input: {
      board: source,
      commit,
      tasks: z
        .array(taskNumber)
        .min(1)
        .max(200)
        .optional()
        .describe("Only these tasks, by their number in the backup."),
      replaceStarter,
    },
    positionals: ["board"],
    flags: { commit: { value: "commit" }, tasks: { name: "task", short: "t", value: "number" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "backup bring-back",
    group: "backup",
    summary: "Add boards from the backup beside the ones here, as they were last saved",
    details: "For boards that were deleted, or came from another server. All of them are added, or none.",
    keywords: ["deleted", "recover", "undelete"],
    input: { boards: z.array(source).min(1).max(100).describe("The backed up boards to add."), replaceStarter },
    positionals: ["boards"],
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "backup key",
    group: "backup",
    summary: "Make the key Cortex backs up to a GitHub repository with, and show how to add it there",
    details:
      "The first step of backing up to GitHub, and of replacing the key there. It gives the public half of a key that opens that one repository, to add on GitHub. Then `backup connect` checks it and starts backing up. Until that is done the backup goes on as it was. Run again for the same repository, it shows the same key.",
    keywords: ["github", "deploy key", "set up", "replace key"],
    examples: [
      { run: "backup key you/board-backup", does: "Make the key for a repository" },
      { run: "backup key", does: "Make a new key for the repository that is connected" },
    ],
    input: {
      repository: repository
        .optional()
        .describe("The GitHub repository, by its address or as owner/name. The connected one unless set."),
    },
    positionals: ["repository"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "backup connect",
    group: "backup",
    summary: "Back up every board to a GitHub repository from now on, once its key is added there",
    details:
      "Run `backup key` first, and add the key it gives to the repository on GitHub. This checks the key, asks for the yes and makes the first backup. Every board goes there, now and every hour, so use a private repository of your own.",
    keywords: ["github", "set up", "repository", "replace key"],
    examples: [{ run: "backup connect you/board-backup", does: "Back up there from now on" }],
    input: { repository: repository.describe("The GitHub repository, by its address or as owner/name.") },
    positionals: ["repository"],
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "backup disconnect",
    group: "backup",
    summary: "Stop backing up to GitHub and forget the key",
    details: "The backups on GitHub stay.",
    keywords: ["github", "stop", "remove"],
    right: "alwaysAsks",
    changes: true,
  }),
] as const;
