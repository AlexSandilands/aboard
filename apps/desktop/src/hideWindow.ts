import type { BrowserWindow } from "electron";

type Hidden = Pick<BrowserWindow, "hide" | "isDestroyed" | "isFullScreen" | "setFullScreen"> & {
  once: (event: "leave-full-screen", listener: () => void) => unknown;
};

/** The windows on their way out of full screen, to be hidden after it. */
const leaving = new WeakSet<Hidden>();

/**
 * Hides the window. On a Mac a window in full screen has a space of its own, which stays there, black, when the window in
 * it is hidden (electron/electron#39572): so it leaves full screen first, and hides once it has.
 */
export function hideWindow(window: Hidden, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "darwin" || !window.isFullScreen()) return window.hide();
  if (leaving.has(window)) return;
  leaving.add(window);
  window.once("leave-full-screen", () => {
    if (leaving.delete(window) && !window.isDestroyed()) window.hide();
  });
  window.setFullScreen(false);
}

/** The window is wanted again, so one still leaving full screen stays. */
export function keepWindow(window: Hidden): void {
  leaving.delete(window);
}
