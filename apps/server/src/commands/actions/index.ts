import type { CommandName } from "@repo/contracts";
import type { AnyAction } from "../types.ts";
import { backupActions } from "./backup.ts";
import { boardActions } from "./boards.ts";
import { cortexActions } from "./cortex.ts";
import { sailActions } from "./sail.ts";
import { startActions } from "./start.ts";
import { taskActions } from "./tasks.ts";

/** Every command Cortex runs, by its name. commands.test.ts holds it to the list in contracts. */
export const ACTIONS: ReadonlyMap<CommandName, AnyAction> = new Map<CommandName, AnyAction>([
  ...startActions,
  ...taskActions,
  ...boardActions,
  ...backupActions,
  ...sailActions,
  ...cortexActions,
]);

export function actionOf(name: CommandName): AnyAction {
  const found = ACTIONS.get(name);
  if (!found) throw new Error(`The command ${name} has no action`);
  return found;
}
