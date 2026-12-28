import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const ROW = "[data-task-card]";
/** Where the primitives put their menus and windows. */
const OVERLAY = "[data-base-ui-portal]";

interface Place {
  /** The row the focus is in, or a control that is in none, such as an empty status's button. */
  holder: Element;
  /** What a row's place is counted in: the tab's panel, a page of its own on a phone, or else the whole list. */
  panel: HTMLElement;
  /** The row's place. None for a control. */
  index: number | null;
}

/**
 * Keeps the keyboard's place in the list. A task that is moved, by the user or by an agent, leaves its section, and the
 * browser then drops the focus that was in it to the top of the page. The row that took its place gets the focus
 * instead, or the tab once there is none left. A button that goes as it is pressed, such as one that clears the filters,
 * gives it to the tab. A phone's results have no tabs: the first of them gets it there, or the results as a whole.
 */
export function useKeepFocus(list: RefObject<HTMLElement | null>) {
  const last = useRef<Place | null>(null);
  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Element;
      const row = target.closest(ROW);
      const panel = target.closest<HTMLElement>("[role=tabpanel]") ?? box;
      last.current = { holder: row ?? target, panel, index: row && [...panel.querySelectorAll(ROW)].indexOf(row) };
    };
    const onFocusOut = (event: FocusEvent) => {
      // To nowhere while it is still there: the user clicked beside the list. One that is taken out says so too.
      if (event.relatedTarget !== null) return;
      queueMicrotask(() => {
        if (last.current?.holder.isConnected && document.activeElement === document.body) last.current = null;
      });
    };
    // Gone elsewhere on purpose, so the place is given up. A menu or a window over the page gives the focus back.
    const onFocusElsewhere = (event: FocusEvent) => {
      const target = event.target as Element;
      if (!box.contains(target) && !target.closest(OVERLAY)) last.current = null;
    };
    document.addEventListener("focusin", onFocusElsewhere);
    box.addEventListener("focusin", onFocusIn);
    box.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusElsewhere);
      box.removeEventListener("focusin", onFocusIn);
      box.removeEventListener("focusout", onFocusOut);
    };
  }, [list]);
  // After every render, as any of them can take the row or the button out.
  useLayoutEffect(() => {
    const place = last.current;
    if (!place || place.holder.isConnected || document.activeElement !== document.body) return;
    last.current = null;
    const titles = place.panel.querySelectorAll<HTMLElement>(`${ROW} [data-row-title]`);
    const next = place.index === null ? undefined : titles[Math.min(place.index, titles.length - 1)];
    const tab = document.getElementById(place.panel.getAttribute("aria-labelledby") ?? "");
    (next ?? tab ?? titles[0] ?? place.panel).focus({ preventScroll: true });
  });
}
