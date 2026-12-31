import type { BoardScope } from "../../boards/types.ts";
import { AppError } from "../../errors.ts";
import type { CommandOn } from "../types.ts";

/** The server the board is one of. Only a test of one board has none, and that has no commands. */
export function serverOf({ ctx }: CommandOn): BoardScope {
  if (!ctx.server) throw new AppError("INTERNAL", "This board is on no server");
  return ctx.server;
}
