import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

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
