import { ASK_SETTINGS_OPERATION, type AskSettingsResult } from "@repo/contracts";
import type { SettingsAsker } from "../../integrations/settingsAsk.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// Cortex's settings Ask, answered here (docs/features/board-layout.md#the-settings-page): Cortex has no CLIs, so this
// machine runs its own Ask on the question and the settings index Cortex sent, with the board's settings it was sent.

export function settingsAskOperation(asker: SettingsAsker): MachineOperation<typeof ASK_SETTINGS_OPERATION.args> {
  return defineOperation({
    spec: ASK_SETTINGS_OPERATION,
    agent: true,
    run: ({ args }): Promise<AskSettingsResult> => asker.ask(args),
  });
}
