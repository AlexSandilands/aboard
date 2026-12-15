import { MOVE_HELLO_PATH } from "@repo/contracts";

/** Whether a path is one of the move API's (ADR 0037), which the cloud guard leaves to the move key its route checks. */
export const isMoveApiPath = (path: string): boolean =>
  path === MOVE_HELLO_PATH || /^\/moves\/[a-z0-9]{16}(?:\/|$)/.test(path);
