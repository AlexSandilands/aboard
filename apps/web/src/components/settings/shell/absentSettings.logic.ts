import type { Backups, CurrentServerMove, GithubStatus, OldBoardsView, SessionInfo } from "@repo/contracts";
import { oldBoardsState } from "../boards/boardFiles.logic";
import { ghInUse } from "../githubApp.logic";

/** What is known of the server so far; undefined where it hasn't said. */
export interface ServerFacts {
  signIn: SessionInfo["signIn"] | undefined;
  backups: Pick<Backups, "bucket"> | undefined;
  oldBoards: { data: OldBoardsView | undefined; error: Error | null };
  move: CurrentServerMove | undefined;
  github: GithubStatus | undefined;
  /** Whether the Cortex page offers this computer. */
  thisComputer: boolean;
}

/**
 * The settings the pages only show while there is something to them, and don't now: a result for one would open a page
 * without it. One the server hasn't answered about counts as not there, so none flashes by.
 */
export function absentSettings({
  signIn,
  backups,
  oldBoards,
  move,
  github,
  thisComputer,
}: ServerFacts): ReadonlySet<string> {
  const old = oldBoardsState(oldBoards);
  const arrived = move?.arrived;
  // One line at most, as MoveLine picks it.
  const line = move?.move
    ? "progress"
    : move?.movedTo
      ? "moved-away"
      : arrived && (arrived.canMoveBack || arrived.canDeleteOld)
        ? "arrived"
        : null;
  const shown: Record<string, boolean> = {
    "board.data.backup-bucket": (signIn !== undefined && signIn !== "local") || (backups?.bucket ?? null) !== null,
    "server.boards.old": old !== null && old !== "reading",
    "server.moves.move": !move?.move && !move?.movedTo,
    "server.moves.progress": line === "progress",
    "server.moves.arrived": line === "arrived",
    "server.moves.moved-away": line === "moved-away",
    "server.fleet.this-computer": thisComputer,
    "integrations.github.gh": ghInUse(github) !== null,
  };
  return new Set(Object.keys(shown).filter((id) => !shown[id]));
}
