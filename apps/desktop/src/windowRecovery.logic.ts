// What to do when the window's page dies (docs/features/desktop.md#when-the-window-crashes). Pure, so the limit that
// keeps a page that crashes as it loads from reloading forever can be tested without a window.

/** Reloads the app makes by itself within `RELOAD_WINDOW_MS`; the next crash asks instead. */
export const MAX_RELOADS = 2;
export const RELOAD_WINDOW_MS = 60_000;

export interface Gone {
  /** Electron's `RenderProcessGoneDetails.reason`. */
  reason: string;
  quitting: boolean;
  /** Whether the window is on screen, so that a question about it can be. */
  shown: boolean;
  /** When the app last reloaded the window by itself. */
  reloads: readonly number[];
  now: number;
}

/** The automatic reloads that still count towards the limit. */
export const recentReloads = (reloads: readonly number[], now: number): number[] =>
  reloads.filter((at) => now - at < RELOAD_WINDOW_MS);

export function decideGone({
  reason,
  quitting,
  shown,
  reloads,
  now,
}: Gone): "ignore" | "reload" | "ask" | "ask-once-shown" {
  if (quitting || reason === "clean-exit") return "ignore";
  if (recentReloads(reloads, now).length < MAX_RELOADS) return "reload";
  return shown ? "ask" : "ask-once-shown";
}
