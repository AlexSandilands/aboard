import {
  isLoopbackAddress,
  parseCortexAddress,
  type BoardList,
  type BoardMove,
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
 * The address the pages offer to switch the app to: where the whole server went, once its owner has finished the move.
 * Null keeps their links:
 * - while the owner can still roll back, which would leave the app on a server that is given up;
 * - when the open board (`moved`) went somewhere else, moved by itself in an older version before the rest went;
 * - for a loopback address, a computer's own Cortex moved back to it: only the app on that computer can show it, and
 *   not as one elsewhere (`movedLine` and `backHereHint` say how).
 */
export function followAddress(
  list: Pick<BoardList, "serverMovedTo"> | undefined,
  moved: BoardMove | null,
  choice: DesktopServerChoice | null,
): string | null {
  const to = choice?.canFollow && moved?.state === "moved" ? originOf(list?.serverMovedTo) : null;
  return to && to === originOf(moved?.to) && !isLoopbackAddress(to) ? to : null;
}

/**
 * How the app shows a board that moved back to a computer's own Cortex, said in place of the switch; null for any other.
 * By the tray, which every app has: Change… in Settings is only for whoever may manage the server (ADR 0051).
 */
export const backHereHint = (moved: BoardMove | null, choice: DesktopServerChoice | null): string | null =>
  choice?.canFollow && moved?.state === "moved" && isLoopbackAddress(moved.to)
    ? "To show it in this app there, choose Where the server runs… in the tray menu (the menu bar on a Mac), then This computer."
    : null;

function originOf(address: string | null | undefined): string | null {
  const parsed = parseCortexAddress(address ?? "");
  return "error" in parsed ? null : parsed.url;
}
