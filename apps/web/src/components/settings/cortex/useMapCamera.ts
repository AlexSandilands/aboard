// Moving around the map: drag to move, scroll (or pinch) to zoom at the pointer, and flying to a
// machine. The camera moves the elements itself; the map only renders again when what it shows changes.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { boxed, type Camera, keepMiddle, type MapLayout, type Spot } from "./mapLayout.logic";

export type Level = "far" | "names" | "boxes";

const HOME: Camera = { k: 1, x: 0, y: 0 };
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Puts everything on the map (`.cortex-at`) where the camera has it. On each element, not as a variable on the map they
 * read: that has the browser work out the styles of everything inside hundreds of machines again on every frame.
 */
function placeAll(el: HTMLElement, { k, x, y }: Camera): void {
  for (const node of el.getElementsByClassName("cortex-at") as HTMLCollectionOf<HTMLElement>) {
    node.style.translate = `${x + Number(node.dataset.x) * k}px ${y + Number(node.dataset.y) * k}px`;
    if (node.dataset.grows !== undefined) node.style.scale = String(k);
  }
}

/** How far in a light has room for its name. */
const namesAt = (l: MapLayout) => 84 / l.cell;

export function useMapCamera(
  stageRef: { current: HTMLDivElement | null },
  layout: MapLayout,
  width: number,
  cards: boolean,
  /** What the map is of: another one is seen from the start, where machines that come and go leave the camera be. */
  of: string,
) {
  const camRef = useRef<Camera>(HOME);
  const movedRef = useRef<() => void>(() => {});
  const flight = useRef(0);
  /** Where the wheel is taking the zoom. */
  const aim = useRef<{ k: number; p: Spot; ms: number } | null>(null);
  const now = useRef({ layout, width, cards });
  useLayoutEffect(() => {
    now.current = { layout, width, cards };
  }, [layout, width, cards]);
  const [view, setView] = useState({ level: "far" as Level, seen: "", home: true, k: 1 });
  const limits = useCallback(() => {
    const { layout: l, cards: few } = now.current;
    return few ? { min: 0.6, max: 2 } : { min: 0.7, max: l.boxesAt * 1.35 };
  }, []);

  const apply = useCallback(
    (next: Camera) => {
      const { layout: l, width: w, cards: few } = now.current;
      const { min, max } = limits();
      const k = Math.min(max, Math.max(min, next.k));
      // Some of the map always stays on screen.
      const keep = (at: number, size: number) => Math.min(size * 0.65, Math.max(size * 0.35 - size * k, at));
      const c = { k, x: keep(next.x, w), y: keep(next.y, l.height) };
      camRef.current = c;
      const el = stageRef.current;
      if (!el) return;
      placeAll(el, c);
      const level: Level = few ? "boxes" : boxed(l, k) ? "boxes" : k >= namesAt(l) ? "names" : "far";
      // Close in, only what is on screen gets its box or its name.
      const seen =
        few || level === "far"
          ? ""
          : l.spots
              .flatMap((s, i) => {
                const x = s.x * k + c.x;
                const y = s.y * k + c.y;
                return x > -90 && x < w + 90 && y > -40 && y < l.height + 40 ? [i] : [];
              })
              .join();
      const home = Math.abs(k - 1) < 0.01 && Math.abs(c.x) < 1 && Math.abs(c.y) < 1;
      const step = Math.round(k * 20) / 20;
      setView((v) =>
        v.level === level && v.seen === seen && v.home === home && v.k === step ? v : { level, seen, home, k: step },
      );
      movedRef.current();
    },
    [limits, stageRef],
  );

  const settle = useCallback(() => {
    if (stageRef.current) placeAll(stageRef.current, camRef.current);
  }, [stageRef]);

  const fly = useCallback(
    (to: Camera) => {
      aim.current = null;
      cancelAnimationFrame(flight.current);
      if (calm()) return apply(to);
      const from = { ...camRef.current };
      const { layout: l, width: w } = now.current;
      const start = performance.now();
      // The point in the middle of the view travels in a straight line, whatever the zoom does.
      const mid = (c: Camera) => ({ x: (w / 2 - c.x) / c.k, y: (l.height / 2 - c.y) / c.k });
      const a = mid(from);
      const b = mid(to);
      const step = (ms: number) => {
        const t = Math.min(1, Math.max(0, (ms - start) / 480));
        const e = 1 - (1 - t) ** 3;
        const k = from.k * (to.k / from.k) ** e;
        // As the zoom goes, so the pan: otherwise the target swings past.
        const p = Math.abs(to.k - from.k) < 0.001 ? e : (1 / k - 1 / from.k) / (1 / to.k - 1 / from.k);
        const m = { x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p };
        apply(t === 1 ? to : { k, x: w / 2 - m.x * k, y: l.height / 2 - m.y * k });
        if (t < 1) flight.current = requestAnimationFrame(step);
      };
      flight.current = requestAnimationFrame(step);
    },
    [apply],
  );

  const flyTo = useCallback(
    (spot: Spot, k = now.current.cards ? 1.4 : now.current.layout.boxesAt * 1.05) => {
      const { layout: l, width: w } = now.current;
      fly({ k, x: w / 2 - spot.x * k, y: l.height / 2 - spot.y * k });
    },
    [fly],
  );

  const zoom = useCallback(
    (by: number, about?: Spot) => {
      const { layout: l, width: w, cards: few } = now.current;
      const { min, max } = limits();
      const c = camRef.current;
      const k = Math.min(max, Math.max(min, c.k * by));
      const at = about ?? { x: w / 2, y: l.height / 2 };
      const to = { k, x: at.x - ((at.x - c.x) / c.k) * k, y: at.y - ((at.y - c.y) / c.k) * k };
      // The buttons never leave you in empty space: the nearest machine comes into view.
      if (!about && !few && by > 1) {
        const off = (s: Spot) => ({ x: s.x * k + to.x - w / 2, y: s.y * k + to.y - l.height / 2 });
        const near = l.spots.map(off).sort((p, q) => Math.hypot(p.x, p.y) - Math.hypot(q.x, q.y))[0];
        if (near && Math.abs(near.x) > w * 0.3) to.x -= near.x - Math.sign(near.x) * w * 0.3;
        if (near && Math.abs(near.y) > l.height * 0.3) to.y -= near.y - Math.sign(near.y) * l.height * 0.3;
      }
      fly(to);
    },
    [fly, limits],
  );

  const shown = useRef<{ of: string; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const was = shown.current;
    const is = { of, width, height: layout.height };
    shown.current = is;
    const resized = was !== null && (was.width !== is.width || was.height !== is.height);
    if (was?.of !== of || resized) {
      cancelAnimationFrame(flight.current);
      aim.current = null;
    }
    apply(was?.of !== of ? HOME : resized ? keepMiddle(camRef.current, was, is) : camRef.current);
  }, [layout, width, of, apply]);

  useEffect(() => {
    const el = stageRef.current!;
    let from: { x: number; y: number; id: number; cam: Camera } | null = null;
    let dragged = false;
    const at = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const down = (e: PointerEvent) => {
      dragged = false;
      if (e.button !== 0 || (e.target as HTMLElement).closest("[data-fixed]")) return;
      cancelAnimationFrame(flight.current);
      aim.current = null;
      from = { x: e.clientX, y: e.clientY, id: e.pointerId, cam: camRef.current };
    };
    const move = (e: PointerEvent) => {
      if (!from || e.pointerId !== from.id) return;
      const dx = e.clientX - from.x;
      const dy = e.clientY - from.y;
      if (!dragged && Math.hypot(dx, dy) < 5) return;
      if (!dragged) {
        dragged = true;
        el.setPointerCapture(e.pointerId);
        el.dataset.dragging = "";
      }
      apply({ k: from.cam.k, x: from.cam.x + dx, y: from.cam.y + dy });
    };
    const up = () => {
      from = null;
      delete el.dataset.dragging;
    };
    // Letting go over a machine after a drag doesn't pick it.
    const click = (e: MouseEvent) => {
      if (!dragged) return;
      dragged = false;
      e.stopPropagation();
      e.preventDefault();
    };
    // Scrolling that began on the page stays the page's until it pauses, or the map would catch it on its way past.
    let passing = -Infinity;
    const elsewhere = (e: WheelEvent) => {
      if (!el.contains(e.target as Node)) passing = e.timeStamp;
    };
    const glide = (ms: number) => {
      const to = aim.current;
      if (!to) return;
      const c = camRef.current;
      const share = calm() ? 1 : 1 - Math.exp(-Math.min(50, Math.max(8, ms - to.ms)) / 55);
      to.ms = ms;
      const rest = Math.abs(to.k / c.k - 1) < 0.003;
      const k = rest ? to.k : c.k * (to.k / c.k) ** share;
      apply({ k, x: to.p.x - ((to.p.x - c.x) / c.k) * k, y: to.p.y - ((to.p.y - c.y) / c.k) * k });
      if (rest) aim.current = null;
      else flight.current = requestAnimationFrame(glide);
    };
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey && e.timeStamp - passing < 220) {
        passing = e.timeStamp;
        return;
      }
      e.preventDefault();
      if ((e.target as HTMLElement).closest("[data-fixed]") || !e.deltaY) return;
      const { min, max } = limits();
      const by = e.deltaMode === 1 ? e.deltaY * 20 : e.deltaY;
      // A trackpad's pinch comes in much smaller steps than a wheel's notches.
      const speed = e.ctrlKey && Math.abs(by) < 30 ? 0.01 : 0.0032;
      const k = Math.min(
        max,
        Math.max(min, (aim.current?.k ?? camRef.current.k) * Math.exp(-Math.max(-120, Math.min(120, by)) * speed)),
      );
      cancelAnimationFrame(flight.current);
      aim.current = { k, p: at(e), ms: aim.current?.ms ?? performance.now() - 16 };
      flight.current = requestAnimationFrame(glide);
    };
    const twice = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest("[data-fixed]")) return;
      zoom(2.2, at(e));
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("click", click, true);
    el.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("wheel", elsewhere, { passive: true, capture: true });
    el.addEventListener("dblclick", twice);
    return () => {
      cancelAnimationFrame(flight.current);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("click", click, true);
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("wheel", elsewhere, { capture: true });
      el.removeEventListener("dblclick", twice);
    };
  }, [apply, limits, stageRef, zoom]);

  return { camRef, movedRef, view, zoom, flyTo, reset: useCallback(() => fly(HOME), [fly]), limits, settle };
}
