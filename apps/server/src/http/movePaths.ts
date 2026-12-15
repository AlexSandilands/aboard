import { MOVE_HELLO_PATH, SERVER_MOVE_BACK_PATH, SERVER_MOVE_HELLO_PATH } from "@repo/contracts";

/**
 * Whether a path is the whole server's move API (ADR 0043) that the old Cortex calls on the new one: its hello, and a
 * move's own calls, which each take that move's key. Nothing else, so a runner's relay to it opens no more than the key.
 */
export const isServerMoveApiPath = (path: string): boolean =>
  path === SERVER_MOVE_HELLO_PATH || /^\/server-moves\/[a-z0-9]{16}(?:\/|$)/.test(path);

/**
 * Whether a path is one of the move API's, a board's (ADR 0037) or the whole server's (ADR 0043), which the cloud guard
 * leaves to the move key its route checks.
 */
export const isMoveApiPath = (path: string): boolean =>
  path === MOVE_HELLO_PATH ||
  path === SERVER_MOVE_BACK_PATH ||
  isServerMoveApiPath(path) ||
  /^\/moves\/[a-z0-9]{16}(?:\/|$)/.test(path);
