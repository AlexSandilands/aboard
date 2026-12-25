import { BOARD_ACCESS_OPERATION } from "@repo/contracts";
import type { BoardAccess } from "../../integrations/agents/boardAccess.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

/** `board.access`: the machine's side of connecting a provider to the board (docs/features/mcp.md#board-access). */
export const boardAccessOperation = (access: BoardAccess): MachineOperation<typeof BOARD_ACCESS_OPERATION.args> =>
  defineOperation({
    spec: BOARD_ACCESS_OPERATION,
    run: async ({ args, signal }) =>
      args.action === "connect"
        ? access.connect(args.provider, args.ours, signal)
        : access.disconnect(args.provider, args.entry, signal),
  });
