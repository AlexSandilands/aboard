import { type RefObject, useEffect, useRef } from "react";
import { useStableCallback } from "./useStableCallback";
import { activeSectionId, isScrolledToBottom, jumpTarget } from "./scrollSpy.logic";

interface ScrollSpyOptions {
  /** The spy attaches to the area once; a new key attaches it again, when `areaRef` moves to another element. */
  attachKey?: unknown;
  /** How far below the area's top a section counts as the one being read; SPY_THRESHOLD_PX when left out. */
  threshold?: number | undefined;
}

/**
 * Scroll-spy over a scroll area: reports the id (the value of `attribute`) of the element being read among those
 * inside `area` that carry `attribute`, whenever it may have changed, and null once the area unmounts. `scrolled` says
 * whether the area scrolled, rather than its content changing size. Settings, Stats and the task details use it to
 * highlight their nav.
 */
export function useScrollSpy(
  areaRef: RefObject<HTMLElement | null>,
  attribute: string,
  onActive: (id: string | null, scrolled: boolean) => void,
  { attachKey, threshold }: ScrollSpyOptions = {},
): void {
  const report = useStableCallback(onActive);
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    let frame = 0;
    let scrolled = false;
    const update = () => {
      frame = 0;
      const top = area.getBoundingClientRect().top;
      const sections = Array.from(area.querySelectorAll<HTMLElement>(`[${attribute}]`), (element) => ({
        id: element.getAttribute(attribute) ?? "",
        top: element.getBoundingClientRect().top - top,
      }));
      report(activeSectionId(sections, { atBottom: isScrolledToBottom(area), threshold }), scrolled);
      scrolled = false;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const onScroll = () => {
      scrolled = true;
      schedule();
    };
    area.addEventListener("scroll", onScroll, { passive: true });
    // Sections grow as their data loads, which moves the ones below without a scroll event.
    const observer = new ResizeObserver(schedule);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    schedule();
    return () => {
      area.removeEventListener("scroll", onScroll);
      observer.disconnect();
      cancelAnimationFrame(frame);
      report(null, false);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- attachKey says the ref holds another element
  }, [areaRef, attribute, report, attachKey, threshold]);
}

/** How long a jump that has come to rest still holds its pick. */
const RELEASE_MS = 100;

/** Scrolls the area to `element`, or to its very top, and lights `id`. `onLanded` runs once it is there. */
export type ScrollJump = (
  element: HTMLElement | "top",
  id: string,
  options: { smooth: boolean; onLanded?: () => void },
) => void;

/**
 * Scroll-spy for a nav that also jumps: the returned function scrolls the area to an element and reports it as the
 * active one. While a jump travels, the spy would light each section it passes, so the pick stays lit until the
 * scroll comes to rest. A jump reports as a scroll.
 */
export function useScrollSpyJump(
  areaRef: RefObject<HTMLElement | null>,
  attribute: string,
  onActive: (id: string | null, scrolled: boolean) => void,
  { attachKey, threshold }: ScrollSpyOptions = {},
): ScrollJump {
  const jumping = useRef<(() => void) | null>(null);
  useScrollSpy(
    areaRef,
    attribute,
    (id, scrolled) => {
      if (!jumping.current) onActive(id, scrolled);
    },
    { attachKey, threshold },
  );
  useEffect(() => () => jumping.current?.(), []);
  return (element, id, { smooth, onLanded }) => {
    const area = areaRef.current;
    if (!area) return;
    onActive(id, true);
    jumping.current?.();
    const top = element === "top" ? 0 : jumpTop(area, element);
    let timer = 0;
    const land = () => {
      // The spy still has updates queued, from the last scroll event or from content that grew for the jump. They
      // must find the pick held: a section too near the end to reach the top would lose its light to the last one.
      timer = window.setTimeout(() => {
        jumping.current = null;
        // Scrolled away meanwhile: the spy ignored that, and may get no further event to correct the pick.
        if (Math.abs(area.scrollTop - top) > 1) area.dispatchEvent(new Event("scroll"));
      }, RELEASE_MS);
      onLanded?.();
    };
    const moves = Math.abs(top - area.scrollTop) > 1;
    const cancel = moves ? afterScroll(area, land) : undefined;
    jumping.current = () => {
      cancel?.();
      clearTimeout(timer);
      jumping.current = null;
    };
    if (moves) area.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
    else land();
  };
}

/**
 * Where to scroll `area` so `element` sits at its top, clear of the element's scroll margin and the area's scroll
 * padding. Only the area is scrolled: scrollIntoView would also scroll the window's frame around it.
 */
function jumpTop(area: HTMLElement, element: HTMLElement): number {
  return jumpTarget({
    offset: element.getBoundingClientRect().top - area.getBoundingClientRect().top,
    clearance:
      (Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0) +
      (Number.parseFloat(getComputedStyle(area).scrollPaddingTop) || 0),
    area,
  });
}

/** Runs `fn` once a smooth scroll in `area` has come to rest, or after a moment where `scrollend` isn't fired. */
export function afterScroll(area: HTMLElement, fn: () => void): () => void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    area.removeEventListener("scrollend", run);
    fn();
  };
  const timer = setTimeout(run, 900);
  area.addEventListener("scrollend", run);
  return () => {
    done = true;
    clearTimeout(timer);
    area.removeEventListener("scrollend", run);
  };
}
