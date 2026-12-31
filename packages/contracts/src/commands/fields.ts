import { z } from "zod";
import type { CommandFlag } from "./define.ts";

// Arguments several commands and MCP tools share, with one text for all of them.

export const taskField = z
  .string()
  .min(1)
  .describe(
    'Task reference: "#42", "42", or the task uuid. An older task may have a machine\'s prefix, "#E7": pass it as written.',
  );

export const actorField = z
  .string()
  .optional()
  .describe("Who is acting, shown in the Logbook. Defaults to your MCP client name.");

/** What a tool's text says in place of attaching screenshots by path, for an agent calling Cortex itself. */
export const NO_IMAGE_PATHS_ON_CORTEX =
  "This server reads no files, so `images` answers NEEDS_RUNNER here: put screenshots in the PR's description instead.";

/** A board by its name or id. */
export const boardRefField = z.string().trim().min(1).max(200).describe("The board, by name or id.");

/** What help says of a task's number, which a shell takes for a comment when it starts with `#`. */
export const typedTask = "The task's number, such as 42, or its id.";

/** How the CLI takes a project: by one flag, whichever way it is named. Cortex finds it (`projectNamed`). */
export const projectFlags = {
  projectId: { name: "project", value: "project", about: "The project, by its name, repository or id." },
  workspacePath: { hidden: true },
  repository: { hidden: true },
} as const satisfies Record<string, CommandFlag>;

/** A project as people name it, in the argument `projectId`: Cortex finds it, and its board, before the action runs. */
export const projectRefField = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .describe("The project, by its name, repository or id. `projects list` has them.");

/** A machine as people name it. Cortex finds it (`machineNamed`). */
export const machineRefField = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The machine, by name or id. `machines list` has them.");

/** What a tool's text says in place of linking the agent's own session or thread, for an agent calling Cortex itself. */
export const NO_SELF_LINK_ON_CORTEX =
  "Don't link your own session or T3 thread here: this server can't tell which one is yours. Link it through the " +
  "runner on your machine, if you have one.";

export const stepField = z
  .string()
  .min(1)
  .describe('Step reference: the "phase.step" label from get_task (e.g. "2.3") or the step id.');
