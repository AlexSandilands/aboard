// Moving around the map: drag to move, scroll (or pinch) to zoom at the pointer, and flying to a
// machine. The camera moves the elements itself; the map only renders again when what it shows changes.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  type Before,
  boxed,
  type Camera,
  cameraBeside,
  cameraFor,
  cameraOn,
  type Drawn,
  homeFor,
  type MapLayout,
  sameSize,
  type Size,
  type Spot,
  zoomLimits,
} from "./mapLayout.logic";

export type Level = "far" | "names" | "boxes";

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
  /** The room it is seen in. */
  frame: Size,
  /** How much of its right side the settings cover. */
  covered: number,
  cards: boolean,
  /** What the user chose to have on it (`chosenOnMap`). */
  of: string,
) {
  const camRef = useRef<Camera>({ k: 1, x: 0, y: 0 });
  /** Whether that is all of it. */
  const homeRef = useRef(true);
  /** What was seen when the settings opened, until the user moves the map: it may have moved itself, out from under them. */
  const beforeRef = useRef<Before | null>(null);
  const seenNow = useCallback((): Before => (homeRef.current ? "home" : camRef.current), []);
  const movedRef = useRef<() => void>(() => {});
  const flight = useRef(0);
  /** Where the wheel is taking the zoom. */
  const aim = useRef<{ k: number; p: Spot; ms: number } | null>(null);
  const now = useRef({ layout, frame, covered, cards });
  useLayoutEffect(() => {
    now.current = { layout, frame, covered, cards };
  }, [layout, frame, covered, cards]);
  const [view, setView] = useState({ level: "far" as Level, seen: "", home: true, k: 1 });
  /** All of the map, in what the settings leave of the room. */
  const home = useCallback(() => {
    const { layout: l, frame: f, covered: c, cards: few } = now.current;
    return homeFor(l, { width: f.width - c, height: f.height }, few);
  }, []);
  const limits = useCallback(() => {
    const { layout: l, frame: f, cards: few } = now.current;
    return zoomLimits(l, few, homeFor(l, f, few).k, home().k);
  }, [home]);
  /** The middle of what is seen of it. */
  const middle = useCallback(() => {
    const { frame: f, covered: c } = now.current;
    return { x: (f.width - c) / 2, y: f.height / 2 };
  }, []);

  const apply = useCallback(
    (next: Camera) => {
      const { layout: l, frame: f, cards: few } = now.current;
      const { min, max } = limits();
      const k = Math.min(max, Math.max(min, next.k));
      // Some of the map always stays on screen.
      const keep = (at: number, side: keyof Size) =>
        Math.min(f[side] * 0.65, Math.max(f[side] * 0.35 - l[side] * k, at));
      const c = { k, x: keep(next.x, "width"), y: keep(next.y, "height") };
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
                return x > -90 && x < f.width + 90 && y > -40 && y < f.height + 40 ? [i] : [];
              })
              .join();
      const all = home();
      const atHome = Math.abs(k - all.k) < 0.01 && Math.abs(c.x - all.x) < 1 && Math.abs(c.y - all.y) < 1;
      homeRef.current = atHome;
      const step = Math.round(k * 20) / 20;
      setView((v) =>
        v.level === level && v.seen === seen && v.home === atHome && v.k === step
          ? v
          : { level, seen, home: atHome, k: step },
      );
      movedRef.current();
    },
    [home, limits, stageRef],
  );

  const settle = useCallback(() => {
    if (stageRef.current) placeAll(stageRef.current, camRef.current);
  }, [stageRef]);

  const fly = useCallback(
    (to: Camera) => {
      aim.current = null;
      beforeRef.current = null;
      cancelAnimationFrame(flight.current);
      if (calm()) return apply(to);
      const from = { ...camRef.current };
      const { x: midX, y: midY } = middle();
      const start = performance.now();
      // The point in the middle of the view travels in a straight line, whatever the zoom does.
      const mid = (c: Camera) => ({ x: (midX - c.x) / c.k, y: (midY - c.y) / c.k });
      const a = mid(from);
      const b = mid(to);
      const step = (ms: number) => {
        const t = Math.min(1, Math.max(0, (ms - start) / 480));
        const e = 1 - (1 - t) ** 3;
        const k = from.k * (to.k / from.k) ** e;
        // As the zoom goes, so the pan: otherwise the target swings past.
        const p = Math.abs(to.k - from.k) < 0.001 ? e : (1 / k - 1 / from.k) / (1 / to.k - 1 / from.k);
        const m = { x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p };
        apply(t === 1 ? to : { k, x: midX - m.x * k, y: midY - m.y * k });
        if (t < 1) flight.current = requestAnimationFrame(step);
      };
      flight.current = requestAnimationFrame(step);
    },
    [apply, middle],
  );

  const flyTo = useCallback(
    (spot: Spot, k = now.current.cards ? Math.max(1.4, home().k) : now.current.layout.boxesAt * 1.05) => {
      fly(cameraOn(spot, k, middle(), limits()));
    },
    [fly, home, limits, middle],
  );
  /** Moves a machine out from under the settings, until they close. */
  const clear = useCallback(
    (spot: Spot) => {
      const before = beforeRef.current ?? seenNow();
      flyTo(spot, camRef.current.k);
      beforeRef.current = before;
    },
    [flyTo, seenNow],
  );

  const zoom = useCallback(
    (by: number, about?: Spot) => {
      const { layout: l, cards: few } = now.current;
      const { min, max } = limits();
      const mid = middle();
      const c = camRef.current;
      const k = Math.min(max, Math.max(min, c.k * by));
      const at = about ?? mid;
      const to = { k, x: at.x - ((at.x - c.x) / c.k) * k, y: at.y - ((at.y - c.y) / c.k) * k };
      // The buttons never leave you in empty space: the nearest machine comes into view.
      if (!about && !few && by > 1) {
        const off = (s: Spot) => ({ x: s.x * k + to.x - mid.x, y: s.y * k + to.y - mid.y });
        const near = l.spots.map(off).sort((p, q) => Math.hypot(p.x, p.y) - Math.hypot(q.x, q.y))[0];
        if (near && Math.abs(near.x) > mid.x * 0.6) to.x -= near.x - Math.sign(near.x) * mid.x * 0.6;
        if (near && Math.abs(near.y) > mid.y * 0.6) to.y -= near.y - Math.sign(near.y) * mid.y * 0.6;
      }
      fly(to);
    },
    [fly, limits, middle],
  );

  const shown = useRef<Drawn | null>(null);
  useLayoutEffect(() => {
    const was = shown.current;
    const is = { of, map: layout, view: frame, home: homeFor(layout, frame, cards) };
    shown.current = is;
    // By what they measure: the same size in a new object must not cut a flight off.
    if (was?.of !== of || !sameSize(was.view, frame) || !sameSize(was.map, layout)) {
      cancelAnimationFrame(flight.current);
      aim.current = null;
    }
    // The place to go back to is one on this map, in this room.
    const { current: before } = beforeRef;
    if (before && before !== "home") beforeRef.current = was?.of !== of ? "home" : cameraFor(before, was, is, limits());
    // All of it stays all of it, also beside the settings.
    apply(homeRef.current || was?.of !== of ? home() : cameraFor(camRef.current, was, is, limits()));
  }, [layout, frame, cards, of, apply, home, limits]);
  const coveredRef = useRef(covered);
  useLayoutEffect(() => {
    const was = coveredRef.current;
    coveredRef.current = covered;
    const before = beforeRef.current ?? (covered > was ? seenNow() : homeRef.current ? "home" : null);
    const next = cameraBeside(camRef.current, before, { was, is: covered }, home(), limits().min);
    if (next !== camRef.current) {
      cancelAnimationFrame(flight.current);
      aim.current = null;
    }
    // Set before the camera is placed: beside the settings, "all of it" is somewhere else.
    if (covered !== was) beforeRef.current = covered > was ? before : null;
    apply(next);
  }, [covered, apply, home, limits, seenNow]);

  useEffect(() => {
    const el = stageRef.current!;
    let from: { x: number; y: number; id: number; cam: Camera } | null = null;
    let dragged = false;
    /** The fingers on the map, and what two of them began with. */
    const fingers = new Map<number, Spot>();
    let pinch: { apart: number; mid: Spot; cam: Camera } | null = null;
    const span = () => {
      const [a, b] = [...fingers.values()] as [Spot, Spot];
      return { apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
    };
    const at = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const down = (e: PointerEvent) => {
      dragged = false;
      if (e.button !== 0 || (e.target as HTMLElement).closest("[data-fixed]")) return;
      cancelAnimationFrame(flight.current);
      aim.current = null;
      if (e.pointerType === "touch") {
        // The first finger down: one still here was lifted where the map couldn't hear it.
        if (e.isPrimary) fingers.clear();
        fingers.set(e.pointerId, at(e));
      }
      if (fingers.size === 2) {
        from = null;
        dragged = true;
        beforeRef.current = null;
        pinch = { ...span(), cam: camRef.current };
        return;
      }
      from = { x: e.clientX, y: e.clientY, id: e.pointerId, cam: camRef.current };
    };
    const move = (e: PointerEvent) => {
      if (fingers.has(e.pointerId)) fingers.set(e.pointerId, at(e));
      if (pinch) {
        const { apart, mid } = span();
        const { min, max } = limits();
        const { cam } = pinch;
        const k = Math.min(max, Math.max(min, (cam.k * apart) / pinch.apart));
        const by = k / cam.k;
        apply({ k, x: mid.x - (pinch.mid.x - cam.x) * by, y: mid.y - (pinch.mid.y - cam.y) * by });
        return;
      }
      if (!from || e.pointerId !== from.id) return;
      const dx = e.clientX - from.x;
      const dy = e.clientY - from.y;
      if (!dragged && Math.hypot(dx, dy) < 5) return;
      if (!dragged) {
        dragged = true;
        beforeRef.current = null;
        el.setPointerCapture(e.pointerId);
        el.dataset.dragging = "";
      }
      apply({ k: from.cam.k, x: from.cam.x + dx, y: from.cam.y + dy });
    };
    const up = (e: PointerEvent) => {
      fingers.delete(e.pointerId);
      pinch = null;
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
      beforeRef.current = null;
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

  const reset = useCallback(() => fly(home()), [fly, home]);
  return { camRef, movedRef, view, zoom, flyTo, clear, reset, limits, settle };
}
