import type { DesktopNotification } from "@repo/contracts";
import { boardRemembers, boardStorageKey, onBoardFound } from "~/lib/boardAddress";
import { desktopBridge } from "~/lib/desktopBridge";
import { useNotificationPrefs } from "~/state/notificationPrefs";
import {
  deliveryTarget,
  isDeliveringTab,
  type PopupPermission,
  reduceTabs,
  type TabMessage,
  type TabState,
} from "./notifications.logic";

/** What a click on a popup opens: the task, and the notification is read; or the part of Settings it is about. */
export type OpenNotification = (n: Pick<DesktopNotification, "id" | "taskId" | "settingsTarget">) => void;

let opener: OpenNotification | null = null;

/** The window's way to open what a popup is about; set while the board is mounted. */
export function setNotificationOpener(next: OpenNotification | null): void {
  opener = next;
}

const TAB_ID = crypto.randomUUID();
let tabs: TabState = { current: null };
let holdsLock = true;

/**
 * Whether the browser turned out not to let a page show a popup. Chrome on Android has the API and grants the
 * permission, but only a service worker may show one there: the constructor throws, and nothing says so before.
 */
let refusesPages = false;

export function popupPermission(): PopupPermission {
  if (!window.isSecureContext) return "insecure";
  return typeof Notification === "undefined" || refusesPages ? "unsupported" : Notification.permission;
}

/** The popup, or null where the browser can't show one: the bell has what it would have said. */
function browserPopup(title: string, options: NotificationOptions): Notification | null {
  try {
    return new Notification(title, options);
  } catch {
    refusesPages = true;
    return null;
  }
}

/**
 * Keeps this tab in step with the others about which one delivers browser notifications (see `reduceTabs`), once the page
 * knows its board's id, which the tabs of a board find each other by. Returns the cleanup.
 */
export function startTabCoordination(): () => void {
  if (boardRemembers()) return coordinateTabs();
  holdsLock = false;
  let stop: (() => void) | null = null;
  const stopWaiting = onBoardFound(() => {
    stop = coordinateTabs();
  });
  return () => {
    stopWaiting();
    stop?.();
  };
}

function coordinateTabs(): () => void {
  const channel =
    typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(boardStorageKey("notification-tabs"));
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes no target origin
  const post = (type: TabMessage["type"]) => channel?.postMessage({ type, tab: TAB_ID } satisfies TabMessage);
  const claim = () => {
    tabs = { current: TAB_ID };
    post("focus");
  };

  // Without Web Locks every tab counts as the holder, so an unclaimed browser may pop up once per tab.
  holdsLock = !navigator.locks;
  let releaseLock: (() => void) | null = null;
  const waiting = new AbortController();
  navigator.locks
    ?.request(
      boardStorageKey("notification-tab-lock"),
      { signal: waiting.signal },
      () =>
        new Promise<void>((resolve) => {
          holdsLock = true;
          releaseLock = resolve;
        }),
    )
    // Stopped while another tab held it.
    .catch(() => {});

  if (channel) {
    channel.addEventListener("message", (event: MessageEvent<TabMessage>) => {
      const message = event.data;
      tabs = reduceTabs(tabs, message);
      // A new tab asking who delivers: the one that does answers.
      if (message.type === "hello" && tabs.current === TAB_ID) post("current");
    });
  }
  if (document.hasFocus()) claim();
  else post("hello");
  const onBye = () => post("bye");
  window.addEventListener("focus", claim);
  window.addEventListener("pagehide", onBye);
  return () => {
    window.removeEventListener("focus", claim);
    window.removeEventListener("pagehide", onBye);
    onBye();
    waiting.abort();
    releaseLock?.();
    channel?.close();
  };
}

/** Shows the OS popup for a new notification, where `deliveryTarget` says one belongs. */
export function deliverNotification({ id, title, body, taskId, settingsTarget }: DesktopNotification): void {
  const bridge = desktopBridge();
  const target = deliveryTarget({
    desktop: bridge !== null,
    focused: document.hasFocus(),
    deliveringTab: isDeliveringTab(tabs, TAB_ID, holdsLock),
    permission: popupPermission(),
    popups: useNotificationPrefs.getState().popups,
  });
  if (target === "desktop") {
    bridge?.notify({ id, title, body, taskId, ...(settingsTarget ? { settingsTarget } : {}) });
  } else if (target === "browser") {
    // The tag lets the OS replace a popup it already shows for the same notification.
    const popupNotification = browserPopup(title, { body, tag: id });
    popupNotification?.addEventListener("click", () => {
      window.focus();
      popupNotification.close();
      opener?.({ id, taskId, ...(settingsTarget ? { settingsTarget } : {}) });
    });
  }
}
