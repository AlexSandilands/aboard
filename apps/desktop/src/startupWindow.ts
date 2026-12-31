/** What says that the app was started at login, and so has to stay in the tray. */
export interface StartedBy {
  /** The login item passed its argument, as it does on Windows and Linux. */
  hiddenArg: boolean;
  /** macOS says that the login item opened the app: a Mac's passes no arguments. */
  openedAtLogin: () => boolean;
}

/**
 * Whether the first window shows. It opens once the app knows what to put in it, and somebody may ask for it before: a click on
 * the tray or the Dock icon (`activate`, which macOS doesn't send for the launch itself), or a second launch. It then shows
 * even when the app was started at login.
 */
export function createStartupWindow(startedBy: StartedBy) {
  let asked = false;
  let mayOpen = false;
  return {
    /** Somebody wants the window. Whether it may open now; when not yet, it shows once it opens. */
    ask(): boolean {
      if (!mayOpen) asked = true;
      return mayOpen;
    },
    /** The window opens now: whether it shows. */
    open(): boolean {
      mayOpen = true;
      return asked || !(startedBy.hiddenArg || startedBy.openedAtLogin());
    },
  };
}
