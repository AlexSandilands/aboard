// What to do when the window's page dies (docs/features/desktop.md#when-the-window-crashes). Pure, so the limit that
// keeps a page that crashes as it loads from reloading forever can be tested without a window.

import { isCortexPage } from "./boards.logic.ts";
import type { ShellPage } from "./shellPage.logic.ts";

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

export type ReloadTarget = { kind: "shell-page"; page: ShellPage } | { kind: "url"; url: string } | { kind: "shown" };

/**
 * What a reload opens: the app's own page that was on screen, or the board at the whole address it was on, so an open
 * task opens again. With neither (it died before its first page), the board last shown (`shown`).
 */
export function reloadTarget(shellPage: ShellPage | null, url: string, cortexPages: string | null): ReloadTarget {
  if (shellPage) return { kind: "shell-page", page: shellPage };
  return isCortexPage(url, cortexPages) ? { kind: "url", url } : { kind: "shown" };
}
