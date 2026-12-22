import { focusManager } from "@tanstack/react-query";

/**
 * Has the queries that ask for it (`refetchOnWindowFocus`) read again when the window gets the focus back. By default
 * they only do once the page was hidden, which a window beside or behind another isn't: the desktop app's while the user
 * is in their browser, or either beside a terminal.
 */
export function refetchOnFocus(target: Pick<EventTarget, "addEventListener" | "removeEventListener">): void {
  focusManager.setEventListener((refetch) => {
    const listener = () => refetch();
    target.addEventListener("visibilitychange", listener);
    target.addEventListener("focus", listener);
    return () => {
      target.removeEventListener("visibilitychange", listener);
      target.removeEventListener("focus", listener);
    };
  });
}
