/*
 * The pure part of how the desktop sidebar and the task panel slide (the DOM part is `slide.ts`): the space beside them
 * changes width every frame, so the main area moves with them, while the sidebar or panel itself moves with a transform.
 */

/**
 * The slide runs this many times the Panel animations setting: 150 ms gives 450 ms, in the 400 to 470 ms
 * range fitted from a recording of Antigravity's right-hand panel opening.
 */
export const SLIDE_SCALE = 3;

/** The slide's curve, fitted frame by frame from the same recording: a fast start and a long, soft tail. */
const SLIDE_CURVE = [0.2, 0.9, 0.25, 1] as const;

/** SLIDE_CURVE as a CSS timing function. */
export const SLIDE_EASING = `cubic-bezier(${SLIDE_CURVE.join(", ")})`;

/**
 * SLIDE_EASING applied to `progress` (0 to 1), for what is drawn by hand alongside a slide the browser eases, such as
 * the relation lines following the cards' snapshots (DependencyLines).
 */
export function slideEase(progress: number): number {
  return cubicBezier(...SLIDE_CURVE, progress);
}

/**
 * The CSS `cubic-bezier(x1, y1, x2, y2)` timing function at `t`: solves the curve's x for `t` (Newton's method, then
 * bisection where that stalls) and returns its y there.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  // Each coordinate is 3(1-s)²s·p1 + 3(1-s)s²·p2 + s³, as a polynomial in s.
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const x = (s: number) => ((ax * s + bx) * s + cx) * s;
  const dx = (s: number) => (3 * ax * s + 2 * bx) * s + cx;
  const y = (s: number) => ((ay * s + by) * s + cy) * s;
  let s = t;
  for (let i = 0; i < 8; i++) {
    const error = x(s) - t;
    if (Math.abs(error) < 1e-6) return y(s);
    const slope = dx(s);
    if (Math.abs(slope) < 1e-6) break;
    s -= error / slope;
  }
  let low = 0;
  let high = 1;
  s = t;
  for (let i = 0; i < 40; i++) {
    const value = x(s);
    if (Math.abs(value - t) < 1e-6) break;
    if (value < t) low = s;
    else high = s;
    s = (low + high) / 2;
  }
  return y(s);
}

/** How long the slide takes for a Panel animations setting of `panelAnimationMs`; 0 is off. */
export function slideDurationMs(panelAnimationMs: number): number {
  return panelAnimationMs > 0 ? Math.round(panelAnimationMs * SLIDE_SCALE) : 0;
}

/**
 * Where the sidebar's slide starts, as a translateX in px from where it now rests. Opening a left sidebar starts it
 * `width` to the left; closing starts it `width` to the right of its new, hidden place. A right sidebar mirrors that.
 * `current` is the offset of a slide still running (0 when none), which the new one continues from so a fast second
 * toggle doesn't jump.
 */
export function slideStartOffset(input: {
  current: number;
  width: number;
  opening: boolean;
  side: "left" | "right";
}): number {
  const towardSidebar = input.side === "left" ? -1 : 1;
  return input.current + (input.opening ? towardSidebar : -towardSidebar) * input.width;
}

/** How long a slide over `distance` px runs: the full duration's share for that part of `width`, as on a turn back. */
export function slideDurationForDistance(durationMs: number, distance: number, width: number): number {
  return width > 0 ? durationMs * Math.min(1, Math.abs(distance) / width) : durationMs;
}

/** How wide the gap beside the sidebar is when a slide starts `from` px from rest: the part of the sidebar on screen. */
export function gapStartWidth(input: { from: number; width: number; opening: boolean }): number {
  const hidden = Math.min(input.width, Math.abs(input.from));
  return input.opening ? input.width - hidden : hidden;
}
