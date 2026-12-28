import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const ROW = "[data-task-card]";
/** Where the primitives put their menus and windows. */
const OVERLAY = "[data-base-ui-portal]";

interface Place {
  row: Element;
  /** What its place is counted in: the tab's panel, a page of its own on a phone, or else the whole list. */
  panel: Element;
  index: number;
}

/**
 * Keeps the keyboard's place in the list. A task that is moved, by the user or by an agent, leaves its section, and the
 * browser then drops the focus that was in it to the top of the page. The row that took
 * its place gets the focus instead, or the tab once there is none left.
 */
export function useKeepFocus(list: RefObject<HTMLElement | null>) {
  const last = useRef<Place | null>(null);
  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const onFocusIn = (event: FocusEvent) => {
      const row = (event.target as Element).closest(ROW);
      const panel = row?.closest("[role=tabpanel]") ?? box;
      last.current = row ? { row, panel, index: [...panel.querySelectorAll(ROW)].indexOf(row) } : null;
    };
    const onFocusOut = (event: FocusEvent) => {
      // To nowhere while the row is still there: the user clicked beside the list. A row that is taken out says so too.
      if (event.relatedTarget !== null) return;
      queueMicrotask(() => {
        if (last.current?.row.isConnected && document.activeElement === document.body) last.current = null;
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
  // After every render, as any of them can take the row out.
  useLayoutEffect(() => {
    const place = last.current;
    if (!place || place.row.isConnected || document.activeElement !== document.body) return;
    last.current = null;
    const titles = place.panel.querySelectorAll<HTMLElement>(`${ROW} [data-row-title]`);
    const next = titles[Math.min(place.index, titles.length - 1)];
    (next ?? document.getElementById(place.panel.getAttribute("aria-labelledby") ?? ""))?.focus({
      preventScroll: true,
    });
  });
}
