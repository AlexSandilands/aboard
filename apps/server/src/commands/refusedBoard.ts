import { AppError } from "../errors.ts";

/** What boardRouting.ts answers an agent's tool call: its code, and what it says to pass, are said as the CLI has them. */
export const refusedBoard = (refused: string): AppError => {
  const [, code, text] = /^([A-Z_]+): ([\s\S]*)$/.exec(refused) ?? [null, "CONFLICT", refused];
  return new AppError(
    code as AppError["code"],
    text.replaceAll(/\b(pass) board\b/gi, "$1 --board").replace("with its board as board", "with its board as --board"),
  );
};
