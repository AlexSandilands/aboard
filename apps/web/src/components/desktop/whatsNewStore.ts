import { DesktopWhatsNew, type DesktopBridge } from "@repo/contracts";
import { create } from "zustand";

type Bridge = Pick<DesktopBridge, "getWhatsNew" | "onWhatsNew">;

/** What the shell said about release notes, shared by the dialog and the Settings switch. */
export function createWhatsNewStore() {
  const useWhatsNew = create<{ whatsNew: DesktopWhatsNew | null }>()(() => ({ whatsNew: null }));
  let asked = false;
  let listens = false;

  const take = (value: unknown) => {
    const parsed = DesktopWhatsNew.safeParse(value);
    if (parsed.success) useWhatsNew.setState({ whatsNew: parsed.data });
  };

  /** Asks the shell and hears of changes, once per page load however many callers there are. */
  async function connect(bridge: Bridge): Promise<void> {
    if (asked) return;
    asked = true;
    // The command line can switch it too. The page keeps this one listener for as long as it is open.
    if (!listens) bridge.onWhatsNew?.(take);
    listens = true;
    try {
      take(await bridge.getWhatsNew?.());
    } catch {
      // Ask again on the next mount.
      asked = false;
    }
  }

  /** The switch shows its new value at once. */
  function show(showReleaseNotes: boolean): void {
    useWhatsNew.setState(({ whatsNew }) => ({ whatsNew: whatsNew && { ...whatsNew, showReleaseNotes } }));
  }

  return { useWhatsNew, connect, show };
}
