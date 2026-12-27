import type { BoardEvent } from "@repo/contracts";

/*
 * What a page nobody can see does with the server's events: a tab in the background, or the desktop window closed to the
 * tray (docs/features/live-sync.md#hidden-pages). It keeps the last one about each thing and works through them once it is
 * shown, instead of drawing a board nobody looks at: Chromium also collects a hidden page's garbage so eagerly that each
 * change cost more there than on screen.
 */

export const pageHidden = (): boolean => document.hidden;

/** Calls `listener` each time the page is shown or hidden. Returns the cleanup. */
export function onPageVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

const followed = new Map<BoardEvent["type"], number>();

/**
 * For something that has to act on an event with the page hidden too, such as saving a choice once a clone is done: these
 * events are then handled as they come. Returns the cleanup.
 */
export function followWhileHidden(type: BoardEvent["type"]): () => void {
  followed.set(type, (followed.get(type) ?? 0) + 1);
  return () => void followed.set(type, (followed.get(type) ?? 1) - 1);
}

export const isFollowedWhileHidden = (type: BoardEvent["type"]): boolean => (followed.get(type) ?? 0) > 0;

/** Every event something follows now: a lost stream may have missed one. */
export const followedWhileHidden = (): BoardEvent["type"][] => [...followed.keys()].filter(isFollowedWhileHidden);
