import type { DesktopBridge } from "@repo/contracts";

// What Settings › General › Desktop app shows of where the app stands with Cortex (docs/features/desktop.md#boards-on-a-cortex).

export const cortexHost = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export type BoardsBridge = Required<
  Pick<DesktopBridge, "getBoards" | "onBoards" | "signInToCortex" | "cancelCortexSignIn">
>;

/** The shell's board methods, or null in a browser or a shell from before Cortex, which then shows no Cortex row. */
export function boardsBridgeOf(bridge: DesktopBridge | null): BoardsBridge | null {
  if (!bridge?.getBoards || !bridge.onBoards) return null;
  if (!bridge.signInToCortex || !bridge.cancelCortexSignIn) return null;
  return bridge as BoardsBridge;
}
