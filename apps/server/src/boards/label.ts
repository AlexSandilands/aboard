import type { BoardScope } from "./types.ts";

/** What another computer calls a board: the computer it is on, and which of that one's boards where there are several. */
export const boardLabel = (machineName: string, server?: Pick<BoardScope, "name" | "boards">): string =>
  server?.boards.several() ? `${machineName} (${server.name()})` : machineName;
