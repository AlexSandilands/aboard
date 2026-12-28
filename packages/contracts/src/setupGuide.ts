import { z } from "zod";

// The setup guide (docs/features/setup-guide.md): what someone new sets up, whether it is there, and what they said to
// the guide. Whether something is set up is always read from the server, never from whether the guide was run.

/** Who starts the agents: the user (`me`), or Sail. It decides which steps the guide has. */
export const SetupPath = z.enum(["me", "sail"]);
export type SetupPath = z.infer<typeof SetupPath>;

/** What can be set up. Every one but `backup`, which only Settings reminds of, is a step of the guide. */
export const SetupItem = z.enum(["agents", "github", "projects", "sail", "backup"]);
export type SetupItem = z.infer<typeof SetupItem>;

/** What the user said to the guide, for every board of the server. */
export const SetupGuide = z.object({
  /** Null until the first question is answered. */
  path: SetupPath.nullable(),
  /** What Settings no longer reminds of (Don't remind me). */
  quiet: z.partialRecord(SetupItem, z.boolean()),
  /** The board's Set up button was dismissed, which is for good. */
  buttonDismissed: z.boolean(),
  /** The guide opened by itself, which it does once. */
  opened: z.boolean(),
});
export type SetupGuide = z.infer<typeof SetupGuide>;

export const DEFAULT_SETUP_GUIDE: SetupGuide = { path: null, quiet: {}, buttonDismissed: false, opened: false };

export const SETUP_PATH = "/api/setup";

/** The guide's GitHub step, where connecting that started there (`?from=`) goes on. */
export const SETUP_GITHUB_PAGE = "/setup?step=github";
export const FROM_SETUP = "setup";

/** `unknown`: a machine or GitHub hasn't said yet, so nothing is shown for it. */
export const SetupState = z.enum(["done", "missing", "unknown"]);
export type SetupState = z.infer<typeof SetupState>;

/** `GET /api/setup`: what is there, from what the server holds already. */
export const SetupStatus = z.record(SetupItem, SetupState);
export type SetupStatus = z.infer<typeof SetupStatus>;
