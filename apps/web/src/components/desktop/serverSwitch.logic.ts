import { parseCortexAddress, type BoardList, type DesktopBridge, type DesktopServerChoice } from "@repo/contracts";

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
 * Null keeps their links: when only the open board moved, by itself in an older version, or while the owner can still
 * roll back, which would leave the app on a server that is given up.
 */
export function followAddress(
  list: Pick<BoardList, "serverMovedTo"> | undefined,
  choice: DesktopServerChoice | null,
): string | null {
  const to = choice?.canFollow ? list?.serverMovedTo : null;
  return to && !("error" in parseCortexAddress(to)) ? to : null;
}
