import { storageKey } from "@repo/contracts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

interface NotificationPrefsState {
  /** Pop-ups on this device. The browser's own permission comes on top of it; the inbox has everything either way. */
  popups: boolean;
  setPopups: (popups: boolean) => void;
}

const NOTIFICATION_PREFS_KEY = storageKey("notification-prefs");

/** Whether this device shows pop-ups, for every board opened on it. */
export const useNotificationPrefs = create<NotificationPrefsState>()(
  persist((set) => ({ popups: true, setPopups: (popups) => set({ popups }) }), {
    name: NOTIFICATION_PREFS_KEY,
    partialize: ({ popups }) => ({ popups }),
    merge: (persisted, current) => ({
      ...current,
      popups: (persisted as Partial<NotificationPrefsState> | undefined)?.popups !== false,
    }),
  }),
);

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  // One tab delivers for all of them, and the switch may be flipped in another.
  window.addEventListener("storage", (event) => {
    if (event.key === NOTIFICATION_PREFS_KEY) void useNotificationPrefs.persist.rehydrate();
  });
}
