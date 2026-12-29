import {
  isServerMoveOver,
  parseCortexAddress,
  type BoardList,
  type CurrentServerMove,
  type DesktopBridge,
  type DesktopServerChoice,
} from "@repo/contracts";

// Switching the desktop app to another server from a page (docs/features/desktop.md#switching-from-a-page).

export type ServerSwitchBridge = Required<
  Pick<DesktopBridge, "getServerChoice" | "chooseServer" | "followMovedServer">
>;

/** The shell's three methods, or null in a browser or a shell from before them: nothing is offered there. */
export function serverSwitchBridgeOf(bridge: DesktopBridge | null): ServerSwitchBridge | null {
  if (!bridge?.getServerChoice || !bridge.chooseServer || !bridge.followMovedServer) return null;
  return bridge as ServerSwitchBridge;
}

/**
 * Where the whole server went, when the open board says it moved and nothing says otherwise; null when only that board
 * did, or it can't be told. Boards no longer move alone, but one that did before Cortex moved as a whole still says so
 * (ADR 0043). A server's move archives every board, and marks the ones it took with one address without a page in it.
 */
export function wholeServerMovedTo({ boards, current }: Pick<BoardList, "boards" | "current">): string | null {
  const to = boards.find(({ id }) => id === current)?.moved?.to;
  if (!to || !/^https?:\/\//i.test(to) || "error" in parseCortexAddress(to)) return null;
  const allWent = boards.every(
    ({ state, moved }) => state === "archived" && (!moved || (moved.state === "moved" && moved.to === to)),
  );
  return allWent ? to : null;
}

/**
 * The address the banner offers to switch the app to; null keeps its link. While the owner still has to finish the move
 * or roll it back, which is done on this server, the app stays on it: `ownersMove` is what an owner's page has read of
 * the move, undefined until it has, and null for anyone else, who can't read it.
 */
export function bannerFollowAddress(
  list: BoardList,
  choice: DesktopServerChoice | null,
  ownersMove: CurrentServerMove | null | undefined,
): string | null {
  if (!choice?.canFollow || ownersMove === undefined) return null;
  if (ownersMove?.move && !isServerMoveOver(ownersMove.move.stage)) return null;
  return wholeServerMovedTo(list);
}
