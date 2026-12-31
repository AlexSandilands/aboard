import { z } from "zod";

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
