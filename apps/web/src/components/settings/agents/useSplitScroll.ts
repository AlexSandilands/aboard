import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * For a split card on a phone, where the detail takes the list's place in one scroller: the detail starts at its top,
 * and going back finds the list where it was. `list` is an element of the list; call the result before a pick opens
 * the detail.
 */
export function useSplitScroll(list: RefObject<HTMLElement | null>, opened: boolean): () => void {
  const left = useRef(0);
  const were = useRef(opened);
  const scroller = useCallback(() => list.current?.closest<HTMLElement>("[data-settings-scroller]") ?? null, [list]);
  useLayoutEffect(() => {
    if (were.current === opened) return;
    were.current = opened;
    const area = scroller();
    if (!area) return;
    const hidden = list.current!.offsetParent === null;
    if (opened && hidden) area.scrollTop = 0;
    if (!opened) area.scrollTop = left.current;
  }, [opened, list, scroller]);
  return useCallback(() => {
    left.current = scroller()?.scrollTop ?? 0;
  }, [scroller]);
}

/**
 * Which half of a split card a phone shows, for a card whose detail always has something in it: the list until an item is
 * opened, or a link leads to one (`start`). `list` goes on an element of the list.
 */
export function useSplitDetail(start: boolean) {
  const list = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState(start);
  const keepPlace = useSplitScroll(list, opened);
  return {
    list,
    opened,
    /** An item was picked. */
    open: () => {
      keepPlace();
      setOpened(true);
    },
    back: () => setOpened(false),
    /** A link led to an item, or to the page. */
    follow: setOpened,
  };
}
