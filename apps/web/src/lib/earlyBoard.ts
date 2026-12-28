import { BOARD_REVISION_HEADER, type BoardSnapshot } from "@repo/contracts";

// index.html asks for the board before this script runs, so its tasks arrive beside the script rather than after:
// docs/features/live-sync.md#the-first-load.

declare global {
  interface Window {
    earlyBoard?: Promise<Response>;
  }
}

let revision: string | null = null;

/** The revision of the early board once it was taken; null when the board was read the usual way. */
export const earlyBoardRevision = (): string | null => revision;

/** The early board, the first time it is asked for. Null when there is none or it failed: ask the usual way, which says why. */
export async function takeEarlyBoard(): Promise<BoardSnapshot | null> {
  const asked = window.earlyBoard;
  if (!asked) return null;
  window.earlyBoard = undefined;
  try {
    const answer = await asked;
    if (!answer.ok) return null;
    const board = (await answer.json()) as BoardSnapshot;
    // One without a revision matches no stream's, so the board is read again.
    revision = answer.headers.get(BOARD_REVISION_HEADER) ?? "";
    return board;
  } catch {
    return null;
  }
}
