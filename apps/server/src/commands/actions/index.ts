import { accountActions } from "./accounts.ts";
import { insightActions } from "./insight.ts";
import { modelActions } from "./models.ts";
import type { CommandName } from "@repo/contracts";
import type { AnyAction } from "../types.ts";
import { automationFileActions } from "./automationFiles.ts";
import { automationActions } from "./automations.ts";
import { backupActions } from "./backup.ts";
import { boardMoveActions } from "./boardMoves.ts";
import { boardActions } from "./boards.ts";
import { cortexActions } from "./cortex.ts";
import { cortexMoveActions } from "./cortexMoves.ts";
import { deviceActions } from "./devices.ts";
import { epicActions } from "./epics.ts";
import { linkActions } from "./links.ts";
import { lookActions } from "./look.ts";
import { machineActions } from "./machines.ts";
import { planActions } from "./plans.ts";
import { projectActions } from "./projects.ts";
import { recurringActions } from "./recurring.ts";
import { settingsActions } from "./settings.ts";
import { skillActions } from "./skills.ts";
import { reviewActions } from "./reviews.ts";
import { sailActions } from "./sail.ts";
import { sailRunActions } from "./sailRuns.ts";
import { sailSetActions } from "./sailSet.ts";
import { startActions } from "./start.ts";
import { suggestionActions } from "./suggestions.ts";
import { taskChangingActions } from "./taskChanges.ts";
import { taskReadingActions } from "./taskLists.ts";
import { taskActions } from "./tasks.ts";
import { taskWorkActions } from "./taskWork.ts";

/** Every command Cortex runs, by its name. commands.test.ts holds it to the list in contracts. */
export const ACTIONS: ReadonlyMap<CommandName, AnyAction> = new Map<CommandName, AnyAction>([
  ...startActions,
  ...lookActions,
  ...projectActions,
  ...machineActions,
  ...deviceActions,
  ...settingsActions,
  ...modelActions,
  ...accountActions,
  ...insightActions,
  ...taskActions,
  ...taskReadingActions,
  ...taskChangingActions,
  ...taskWorkActions,
  ...planActions,
  ...epicActions,
  ...linkActions,
  ...reviewActions,
  ...automationActions,
  ...automationFileActions,
  ...recurringActions,
  ...suggestionActions,
  ...skillActions,
  ...boardActions,
  ...boardMoveActions,
  ...backupActions,
  ...sailActions,
  ...sailRunActions,
  ...sailSetActions,
  ...cortexActions,
  ...cortexMoveActions,
]);

export function actionOf(name: CommandName): AnyAction {
  const found = ACTIONS.get(name);
  if (!found) throw new Error(`The command ${name} has no action`);
  return found;
}
