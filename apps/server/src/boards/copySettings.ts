import type { CustomHandoffs } from "@repo/contracts";
import { SAIL_ENGINE_KEY } from "../services/sail.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { EXPORTED_SETTINGS } from "../services/settings.ts";
import { transaction, type Db } from "../db/database.ts";
import { createSettingsRepo } from "../db/repos/settings.ts";
import { createSql } from "../db/repos/sql.ts";

/**
 * What a backup leaves out because it is this computer's, which a new board on this computer wants, and which a
 * migration into the Cortex this computer runs tasks for carries (#399).
 */
export const THIS_COMPUTERS = ["t3Token", "t3Access", "terminal", "terminalOpenIn", "socialNetwork"];
/** Not a new board's: what names a project, and the views, which filter by them. */
const ANOTHER_BOARDS = new Set([GENERAL_PROJECT_KEY, "savedViews"]);

/**
 * What a new board takes over from the one it is made from. An allow-list, as a backup's is: a setting added later stays
 * out until someone decides otherwise. Sail's limits and defaults come along, and none of its switches: they are in
 * tables of their own, so on the new board nothing runs until the user switches it on. Neither does the backup.
 */
export const COPIED_SETTINGS: ReadonlySet<string> = new Set(
  [...EXPORTED_SETTINGS, ...THIS_COMPUTERS].filter((key) => !ANOTHER_BOARDS.has(key)),
);

function forNewBoard(key: string, value: unknown): unknown {
  // Preview everything is a switch of the other board's Sail, not a limit.
  if (key === SAIL_ENGINE_KEY) return { ...(value as object), dryRun: false };
  // One limited to the other board's projects would be offered on none here.
  if (key === "customHandoffs") return (value as CustomHandoffs).filter((handoff) => handoff.projectIds === null);
  return value;
}

/**
 * What a runner's store for another board takes from its first store, and keeps in step with it (runner/stores.ts): what
 * the user set on the machine itself. The board's own settings come from the board (`PUT /fleet/settings`).
 */
export const MACHINES_SETTINGS: readonly string[] = ["machineName", ...THIS_COMPUTERS];

export function copySettings(from: Db, to: Db, keys: ReadonlySet<string> = COPIED_SETTINGS): void {
  const source = createSettingsRepo(createSql(from));
  const target = createSettingsRepo(createSql(to));
  transaction(to, () => {
    for (const [key, value] of source.all()) {
      if (!keys.has(key)) continue;
      target.set(key, forNewBoard(key, value));
    }
  });
}
