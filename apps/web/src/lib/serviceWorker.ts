import { SERVICE_WORKER_PATH } from "@repo/contracts";
import { desktopBridge } from "./desktopBridge";

/**
 * Registers the service worker that makes the board installable. Not in the desktop app, which is installed already, nor
 * from Vite's dev server. A browser has none over plain http, but for this computer's own address.
 */
export function registerServiceWorker(production = import.meta.env.PROD): void {
  if (!production || desktopBridge() || !("serviceWorker" in navigator)) return;
  // The app works without it, so a refusal (a private window, a blocked site) only means it can't be installed.
  navigator.serviceWorker.register(SERVICE_WORKER_PATH, { scope: "/", updateViaCache: "none" }).catch(() => {});
}
