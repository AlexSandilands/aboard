import { DesktopBoards, type DesktopBoardChoice } from "@repo/contracts";
import { useEffect, useMemo, useState } from "react";
import { desktopBridge } from "~/lib/desktopBridge";
import { boardsBridgeOf } from "./desktopBoards.logic";

export interface DesktopBoardsControl {
  boards: DesktopBoards;
  show: (choice: DesktopBoardChoice) => void;
  signIn: () => void;
  cancelSignIn: () => void;
}

/** What the shell sent, read so a shell newer or older than the page can't hand it a shape it doesn't know. */
const parse = (value: unknown): DesktopBoards | null => {
  const parsed = DesktopBoards.safeParse(value);
  return parsed.success ? parsed.data : null;
};

/**
 * The boards of Cortex's the desktop app can show, kept current as the shell reports changes. Null outside the desktop
 * shell, in one from before Cortex, and until it has answered.
 */
export function useDesktopBoards(): DesktopBoardsControl | null {
  const bridge = useMemo(() => boardsBridgeOf(desktopBridge()), []);
  const [boards, setBoards] = useState<DesktopBoards | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const unsubscribe = bridge.onBoards((next) => {
      const parsed = parse(next);
      if (parsed) setBoards(parsed);
    });
    const load = async () => {
      const parsed = parse(await bridge.getBoards());
      // A change pushed meanwhile is newer; keep it.
      if (live && parsed) setBoards((current) => current ?? parsed);
    };
    void load();
    return () => {
      live = false;
      unsubscribe();
    };
  }, [bridge]);
  return useMemo(
    () =>
      bridge && boards
        ? {
            boards,
            show: (choice) => bridge.showBoard(choice),
            signIn: () => bridge.signInToCortex(),
            cancelSignIn: () => bridge.cancelCortexSignIn(),
          }
        : null,
    [bridge, boards],
  );
}
