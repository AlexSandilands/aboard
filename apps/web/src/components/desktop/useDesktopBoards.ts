import {
  DesktopBoards,
  DesktopCortexAddressResult,
  type DesktopBoardChoice,
  type DesktopBridge,
} from "@repo/contracts";
import { useEffect, useMemo, useState } from "react";
import { desktopBridge } from "~/lib/desktopBridge";

export interface DesktopBoardsControl {
  boards: DesktopBoards;
  show: (choice: DesktopBoardChoice) => void;
  setCortexAddress: (address: string | null) => Promise<DesktopCortexAddressResult>;
  signIn: () => void;
  cancelSignIn: () => void;
  signOut: () => void;
}

type BoardsBridge = Required<
  Pick<
    DesktopBridge,
    | "getBoards"
    | "onBoards"
    | "showBoard"
    | "setCortexAddress"
    | "signInToCortex"
    | "cancelCortexSignIn"
    | "signOutOfCortex"
  >
>;

/** The shell's board methods, or null in a browser or a shell from before Cortex. */
function boardsBridge(): BoardsBridge | null {
  const bridge = desktopBridge();
  if (!bridge?.getBoards || !bridge.onBoards || !bridge.showBoard || !bridge.setCortexAddress) return null;
  if (!bridge.signInToCortex || !bridge.cancelCortexSignIn || !bridge.signOutOfCortex) return null;
  return bridge as BoardsBridge;
}

/** What the shell sent, read so a shell newer or older than the page can't hand it a shape it doesn't know. */
const parse = (value: unknown): DesktopBoards | null => {
  const parsed = DesktopBoards.safeParse(value);
  return parsed.success ? parsed.data : null;
};

/**
 * The boards the desktop app can show, on this computer and on Cortex, kept current as the shell reports changes. Null
 * outside the desktop shell, in one from before Cortex, and until it has answered.
 */
export function useDesktopBoards(): DesktopBoardsControl | null {
  const bridge = useMemo(() => boardsBridge(), []);
  const [boards, setBoards] = useState<DesktopBoards | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    // What the shell pushes is said for the page on screen, which is this one: it may change the address only there.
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
            setCortexAddress: async (address) => {
              const parsed = DesktopCortexAddressResult.safeParse(await bridge.setCortexAddress(address));
              return parsed.success
                ? parsed.data
                : { ok: false, error: "The app gave an answer this page can't read." };
            },
            signIn: () => bridge.signInToCortex(),
            cancelSignIn: () => bridge.cancelCortexSignIn(),
            signOut: () => bridge.signOutOfCortex(),
          }
        : null,
    [bridge, boards],
  );
}
