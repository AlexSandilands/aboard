import { boardMachineName } from "@repo/contracts";
import type { BoardScope } from "./types.ts";

/**
 * What another computer calls a board: the computer it is on, and which of that one's boards where there are several. A name
 * that already says which (a board's default one) stays as it is.
 */
export function boardLabel(machineName: string, server?: Pick<BoardScope, "boardId" | "name" | "boards">): string {
  if (!server?.boards.several()) return machineName;
  const name = server.name();
  const ending = boardMachineName("x", { id: server.boardId, name }).slice(1);
  return machineName.endsWith(ending) ? machineName : `${machineName} (${name})`;
}
