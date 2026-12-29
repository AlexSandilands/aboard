import { keyTakesOver, revealScrollTarget, settleReveal, type SettleProgress, visibleFrom } from "./reveal.logic";

/** Longest a smooth scroll is waited on before the card flashes anyway (browsers without `scrollend`). */
const SCROLL_SETTLE_MS = 1200;
/** What counts as the user taking over from an instant reveal or a jump to a lane: a scroll (by wheel, touch or scrollbar), a click, a key. */
const USER_INPUT = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/** Calls `takeOver` when the user takes over, until the function it returns is called. */
export function onUserInput(takeOver: () => void): () => void {
  const listener = (event: Event) => {
    if (event instanceof KeyboardEvent && !keyTakesOver(event)) return;
    takeOver();
  };
  // In the capture phase, so a handler that stops the event can't hide it.
  for (const type of USER_INPUT) window.addEventListener(type, listener, { capture: true, passive: true });
  return () => {
    for (const type of USER_INPUT) window.removeEventListener(type, listener, true);
  };
}

/** Ends the instant reveal still aiming, if any, so a newer reveal never fights it over the scroll. */
let endInstantReveal: (() => void) | null = null;

/**
 * Scrolls the board's or the list's scroll box to a card (smoothly, or at once under reduced motion), then flashes a
 * ring round it. `covered` is the height of the sticky headers, which hide the top of the box; so does the stuck
 * priority lane (found in the box by its `data-stuck`) for a card that isn't in it.
 */
export function revealCard(scroller: HTMLElement, covered: number, card: Element): void {
  endInstantReveal?.();
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const align = (behavior: ScrollBehavior, el: Element): boolean => {
    const box = scroller.getBoundingClientRect();
    // Only a stuck lane covers the board: a pinned one still in its place shrinks to its cap when it sticks.
    const lane = scroller.querySelector<HTMLElement>("[data-stuck]");
    const view = {
      top: visibleFrom(box.top, covered, lane && !lane.contains(el) ? lane.getBoundingClientRect().bottom : null),
      left: box.left,
      bottom: box.top + scroller.clientHeight,
      right: box.left + scroller.clientWidth,
    };
    const target = revealScrollTarget(view, el.getBoundingClientRect(), {
      top: scroller.scrollTop,
      left: scroller.scrollLeft,
    });
    if (!target) return false;
    // The box clamps to its ends: a scroll it can't make fires no `scrollend`, so don't wait for one.
    const top = Math.min(Math.max(target.top, 0), scroller.scrollHeight - scroller.clientHeight);
    const left = Math.min(Math.max(target.left, 0), scroller.scrollWidth - scroller.clientWidth);
    if (Math.abs(top - scroller.scrollTop) < 1 && Math.abs(left - scroller.scrollLeft) < 1) return false;
    scroller.scrollTo({ top, left, behavior });
    return true;
  };

  // A card in the stuck lane is reached by scrolling the lane, which keeps its own cards inside its height cap.
  const scrollStuckLane = (behavior: ScrollBehavior, el: Element): boolean => {
    if (!el.closest("[data-stuck]")) return false;
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior });
    return true;
  };

  if (reduceMotion) {
    revealInstantly(scroller, card, (el) => {
      if (!scrollStuckLane("instant", el)) align("instant", el);
    });
    return;
  }

  // Checked again after each aim, since scrolling the board can be what sticks the lane.
  const revealInStuckLane = (el: Element): boolean => {
    if (!scrollStuckLane("smooth", el)) return false;
    flash(el, false);
    return true;
  };
  if (revealInStuckLane(card)) return;
  if (!align("smooth", card)) {
    flash(card, false);
    return;
  }
  // Flash once the card has arrived. Cards off screen are laid out at an estimated height, and the panel may still
  // be docking, so the first aim can fall a little short: one correction after it settles.
  whenScrollSettled(scroller, () => {
    // An update can swap the card's node meanwhile (it moved row) or remove it (archived, its lane folded): aim at
    // the fresh node, or stop when there is none.
    const current = liveCard(scroller, card);
    if (!current || revealInStuckLane(current)) return;
    if (!align("smooth", current)) {
      flash(current, false);
      return;
    }
    whenScrollSettled(scroller, () => {
      const arrived = liveCard(scroller, current);
      if (arrived && !revealInStuckLane(arrived)) flash(arrived, false);
    });
  });
}

/**
 * Jumps to the card with `aim` and aims again each frame until it stays put (`settleReveal`), then flashes it once.
 * One aim can miss: cards near the target take their real height only once the jump has brought them on screen, and a
 * pinned lane shrinks and starts covering the board once the scroll has stuck it. The user's own input ends it at once.
 */
function revealInstantly(scroller: HTMLElement, card: Element, aim: (card: Element) => void): void {
  const start = performance.now();
  let current = card;
  let progress: SettleProgress = { at: null, still: 0 };
  let frame = 0;
  const end = () => {
    cancelAnimationFrame(frame);
    stopListening();
    endInstantReveal = null;
    if (current.isConnected) flash(current, true);
  };
  const step = () => {
    // The node can be swapped meanwhile (the card moved row); with none left, `end` has nothing to flash.
    const live = liveCard(scroller, current);
    if (!live) {
      end();
      return;
    }
    current = live;
    aim(current);
    const { top, left } = current.getBoundingClientRect();
    const next = settleReveal(
      progress,
      { card: { top, left }, scroll: { top: scroller.scrollTop, left: scroller.scrollLeft } },
      { elapsed: performance.now() - start, pinned: !!scroller.querySelector("[data-pinned]") },
    );
    if (next.done) {
      end();
      return;
    }
    progress = next;
    frame = requestAnimationFrame(step);
  };
  const stopListening = onUserInput(end);
  endInstantReveal = end;
  step();
}

/** The card if it is still on the page, else the node now drawn for the same task, else null. */
function liveCard(scroller: HTMLElement, card: Element): Element | null {
  if (card.isConnected) return card;
  const id = card.getAttribute("data-task-card");
  return id ? scroller.querySelector(`[data-task-card="${CSS.escape(id)}"]`) : null;
}

/** Calls `done` once the box has stopped scrolling, or after a moment where `scrollend` doesn't exist or never comes. */
export function whenScrollSettled(scroller: HTMLElement, done: () => void): void {
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    scroller.removeEventListener("scrollend", settle);
    window.clearTimeout(timer);
    done();
  };
  const timer = window.setTimeout(settle, SCROLL_SETTLE_MS);
  scroller.addEventListener("scrollend", settle);
}

/**
 * A ring that fades out. Drawn with the Web Animations API rather than a class, which React would drop whenever the
 * card re-renders. Under reduced motion it holds and ends without a fade.
 */
function flash(card: Element, reduceMotion: boolean): void {
  const ring = "0 0 0 2px var(--color-ring)";
  const keyframes: Keyframe[] = reduceMotion
    ? [{ boxShadow: ring }, { boxShadow: ring }]
    : [
        { boxShadow: ring, offset: 0 },
        { boxShadow: ring, offset: 0.35 },
        { boxShadow: "0 0 0 2px transparent", offset: 1 },
      ];
  card.animate(keyframes, { duration: reduceMotion ? 1200 : 1600, easing: "ease-out" });
}
