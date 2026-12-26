// What the map is drawn on and with: space behind it, the lines, the light on them, and the dust around Cortex. One
// canvas, no library. Only the light on the lines and Cortex's dust move, and a few stars twinkle.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { drawCore, rgbOf } from "./drawCore";
import { isWorking, type MachineView } from "./machines.logic";
import {
  boxed,
  type Camera,
  clearStretches,
  curveTo,
  type MapLayout,
  type Size,
  type Stretch,
} from "./mapLayout.logic";

const noise = (i: number, salt: number) => {
  const v = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return v - Math.floor(v);
};
const DUST = Array.from({ length: 34 }, (_, i) => ({
  far: 0.62 + noise(i, 1) * 0.95,
  start: noise(i, 2) * Math.PI * 2,
  speed: (0.05 + noise(i, 3) * 0.09) * (noise(i, 4) > 0.25 ? 1 : -1),
  flat: 0.55 + noise(i, 5) * 0.45,
  tilt: noise(i, 6) * Math.PI,
  size: 0.6 + noise(i, 7) * 1.1,
  blink: noise(i, 8) * 6,
}));
/** Three depths of stars. A third of them gather in a band across the sky. */
const STARS = Array.from({ length: 340 }, (_, i) => {
  const band = i % 3 === 0;
  const x = noise(i, 11);
  const spread = (noise(i, 12) + noise(i, 13) + noise(i, 14)) / 3 - 0.5;
  return {
    x,
    y: band ? 0.78 - x * 0.56 + spread * 0.42 : noise(i, 15),
    depth: i % 11 === 0 ? 0.5 : i % 4 === 0 ? 0.3 : 0.14,
    size: i % 23 === 0 ? 1.25 : i % 5 === 0 ? 0.85 : 0.55,
    light: (band ? 0.2 : 0.16) + noise(i, 16) * 0.42,
    blink: i % 9 === 0 ? 0.3 + noise(i, 17) * 0.6 : 0,
    tint: i % 6 === 0,
  };
});
const wrap = (v: number, size: number) => ((v % size) + size) % size;

interface Scene {
  layout: MapLayout;
  /** The room it is seen in. */
  frame: Size;
  machines: readonly MachineView[];
  lit: readonly boolean[];
  cards: boolean;
  focus: string;
  agents: number;
}

/**
 * Draws the scene. It stops while the map is out of sight, behind something (`behind`) or the window hidden, and stands
 * still for reduced motion.
 */
export function useMapSky(
  stageRef: { current: HTMLDivElement | null },
  camRef: { current: Camera },
  movedRef: { current: () => void },
  scene: Scene,
  /** Something covers all of it, which an IntersectionObserver doesn't notice. */
  behind: boolean,
) {
  const [still, setStill] = useState(false);
  const now = useRef(scene);
  const behindRef = useRef(behind);
  const settleRef = useRef<() => void>(() => {});
  // Lines fade in when the map is laid out again.
  const laid = useRef({ layout: scene.layout, at: -Infinity });
  useLayoutEffect(() => {
    now.current = scene;
    if (laid.current.layout !== scene.layout) laid.current = { layout: scene.layout, at: performance.now() };
    movedRef.current();
  }, [movedRef, scene]);
  useEffect(() => {
    const host = stageRef.current!;
    const canvas = host.querySelector("canvas")!;
    const ctx = canvas.getContext("2d")!;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    // Kept, as a list read on every frame never says it changed: in Chromium the read takes the change in first.
    let calm = motion.matches;
    let seen = true;
    let frame = 0;
    let colours = { glow: "", line: "", card: "", rgb: [0, 0, 0] as readonly [number, number, number], dark: true };
    let read = -Infinity;
    const dot = (x: number, y: number, r: number) => {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    };

    const space = (w: number, h: number, t: number) => {
      const { layout: l } = now.current;
      const { k, x: px, y: py } = camRef.current;
      const cx = l.cx * k + px;
      const cy = l.cy * k + py;
      const ink = colours.dark ? "#fff" : colours.glow;
      // Two faint clouds, and the band of the galaxy.
      const cloud = (x: number, y: number, r: number, colour: string, alpha: number) => {
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, colour);
        g.addColorStop(1, "transparent");
        ctx.globalAlpha = alpha;
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      };
      const drift = { x: px * 0.1, y: py * 0.1 };
      cloud(
        w * 0.14 + drift.x,
        h * 0.82 + drift.y,
        w * 0.42,
        colours.dark ? "rgb(76 58 160)" : "rgb(150 130 240)",
        colours.dark ? 0.17 : 0.1,
      );
      cloud(
        w * 0.88 + drift.x,
        h * 0.16 + drift.y,
        w * 0.4,
        colours.dark ? "rgb(24 104 128)" : "rgb(110 190 220)",
        colours.dark ? 0.16 : 0.12,
      );
      cloud(cx, cy, 230 + 60 * Math.min(k, 2.5), colours.glow, colours.dark ? 0.13 : 0.1);
      for (const s of STARS) {
        const grow = 1 + (k - 1) * s.depth * 0.12;
        const x = wrap((s.x * w - w / 2) * grow + w / 2 + px * s.depth * 0.5, w);
        const y = wrap((s.y * h - h / 2) * grow + h / 2 + py * s.depth * 0.5, h);
        ctx.globalAlpha =
          s.light * (colours.dark ? 1 : 0.62) * (s.blink ? 0.6 + 0.4 * Math.sin(t * s.blink + s.x * 40) : 1);
        ctx.fillStyle = s.tint ? colours.glow : ink;
        dot(x, y, s.size);
      }
      // Orbits: the ones the lights sit on, or a few around Cortex when there are cards.
      const few = now.current.cards;
      const rings = few ? [1, 1.75, 2.6, 3.6].map((n) => ({ x: 118 * n, y: 62 * n })) : l.rings;
      ctx.strokeStyle = colours.glow;
      ctx.lineWidth = 1;
      rings.forEach((r, i) => {
        ctx.globalAlpha = (colours.dark ? 0.11 : 0.16) * (few ? 1 - i * 0.18 : rings.length > 4 ? 0.62 : 0.9);
        ctx.beginPath();
        ctx.ellipse(cx, cy, r.x * k, r.y * k, few ? -0.14 : 0, 0, Math.PI * 2);
        ctx.stroke();
      });
    };

    let cleared: { l: MapLayout; k: number; lines: Stretch[] } | null = null;
    const clearAt = (l: MapLayout, k: number) => {
      if (cleared?.l !== l || cleared.k !== k) cleared = { l, k, lines: clearStretches(l, k) };
      return cleared.lines;
    };

    const draw = (ms: number) => {
      const { layout: l, frame: room, machines: all, lit: on, cards: few, focus: at } = now.current;
      const { k, x: px, y: py } = camRef.current;
      const t = ms / 1000;
      if (ms - read > 1000 || ms < read) {
        // The canvas has them as its own colours, so the theme's formulas come out worked out.
        const css = getComputedStyle(canvas);
        colours = {
          glow: css.color,
          line: css.outlineColor,
          card: css.borderTopColor,
          rgb: rgbOf(css.color),
          dark: document.documentElement.classList.contains("dark"),
        };
        read = ms;
      }
      const ratio = Math.min(2, devicePixelRatio || 1);
      const { width: w, height: h } = room;
      if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(h * ratio);
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.setLineDash([]);
      space(w, h, t);
      const X = (v: number) => v * k + px;
      const Y = (v: number) => v * k + py;
      const cx = X(l.cx);
      const cy = Y(l.cy);
      const orb = l.orb * orbScale(k, few);
      const many = all.length;
      const near = few ? k : Math.min(2, Math.sqrt(k));
      const clear = few || !boxed(l, k) ? null : clearAt(l, k);
      const come = calm ? 1 : Math.min(1, Math.max(0, (ms - laid.current.at) / 420));
      all.forEach((m, i) => {
        if (!l.spots[i]) return;
        const curve = curveTo(l, i, few);
        const a = { x: X(curve.a.x), y: Y(curve.a.y) };
        const b = { x: X(curve.b.x), y: Y(curve.b.y) };
        const end = { x: X(curve.end.x), y: Y(curve.end.y) };
        const shows = clear?.[i];
        const along = (q: number) => ({ x: cx + (end.x - cx) * q, y: cy + (end.y - cy) * q });
        if (shows) {
          const p = along(shows.from);
          const q = along(shows.to);
          if (shows.from >= shows.to || Math.max(p.x, q.x) < 0 || Math.min(p.x, q.x) > w) return;
          if (Math.max(p.y, q.y) < 0 || Math.min(p.y, q.y) > h) return;
        }
        const away = m.state === "offline" || m.state === "connecting";
        const working = isWorking(m);
        const focused = m.id === at;
        const dim = (on[i] ? 1 : 0.12) * come;
        ctx.setLineDash(away ? [3, 5] : []);
        ctx.lineWidth = few ? (focused ? 1.75 : 1.35) : focused ? 1.5 : Math.min(1.3, 0.8 * near);
        ctx.strokeStyle = working || focused || !few ? colours.glow : colours.line;
        const close = Math.min(many > 100 ? 1.1 : 2.4, near ** 2);
        ctx.globalAlpha = Math.min(
          0.9,
          dim *
            (few
              ? focused
                ? 0.95
                : working
                  ? 0.7
                  : away
                    ? 0.45
                    : 0.5
              : focused
                ? 0.85
                : (working ? (many > 100 ? 0.2 : 0.32) : many > 100 ? 0.05 : 0.13) * close),
        );
        ctx.beginPath();
        if (shows) {
          const p = along(shows.from);
          const q = along(shows.to);
          if (shows.from > 0) {
            // It comes out from behind a box: faded in, or it would look plugged into that one.
            const fade = ctx.createLinearGradient(p.x, p.y, q.x, q.y);
            fade.addColorStop(0, "transparent");
            fade.addColorStop(0.7, colours.glow);
            ctx.strokeStyle = fade;
          }
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
        } else {
          ctx.moveTo(cx, cy);
          ctx.bezierCurveTo(a.x, a.y, b.x, b.y, end.x, end.y);
        }
        ctx.stroke();
        if (curve.port) {
          // Where it plugs in: a small socket on the card's edge.
          ctx.setLineDash([]);
          ctx.globalAlpha = come;
          ctx.fillStyle = colours.card;
          dot(end.x, end.y, 4 * k);
          ctx.fillStyle = working || focused ? colours.glow : colours.line;
          ctx.globalAlpha = (away ? 0.5 : 1) * come;
          dot(end.x, end.y, 2.4 * k);
        }
        if (!working) return;
        ctx.fillStyle = colours.glow;
        const each = few ? m.running : 1;
        for (let n = 0; n < Math.min(3, each); n++) {
          const p = (t * (few ? 0.3 : 0.24) + n / each + ((i * 0.37) % 1)) % 1;
          for (let tail = 0; tail < 7; tail++) {
            const q = p - tail * 0.011;
            if (q < (shows?.from ?? 0)) break;
            if (shows && q > shows.to) continue;
            const u = 1 - q;
            const x = u ** 3 * cx + 3 * u * u * q * a.x + 3 * u * q * q * b.x + q ** 3 * end.x;
            const y = u ** 3 * cy + 3 * u * u * q * a.y + 3 * u * q * q * b.y + q ** 3 * end.y;
            const ease = Math.min(1, (1 - p) * 9);
            if (tail === 0) {
              ctx.globalAlpha = dim * 0.22 * ease;
              dot(x, y, (few ? 6 : 3.6) * near);
            }
            ctx.globalAlpha = dim * ease * (1 - tail / 7);
            dot(x, y, (few ? 2.3 : 1.5) * near * (1 - tail * 0.09));
          }
        }
      });
      ctx.setLineDash([]);
      drawCore(ctx, "map", {
        x: cx,
        y: cy,
        r: orb / 2,
        t,
        glow: colours.rgb,
        dark: colours.dark,
        busy: Math.min(1, now.current.agents / 24),
      });
      ctx.fillStyle = colours.glow;
      for (const d of DUST) {
        const angle = d.start + t * d.speed;
        const r = orb * d.far;
        const x = Math.cos(angle) * r;
        const y = Math.sin(angle) * r * d.flat;
        ctx.globalAlpha = 0.18 + 0.42 * (0.5 + 0.5 * Math.sin(t * 0.7 + d.blink));
        dot(cx + x * Math.cos(d.tilt) - y * Math.sin(d.tilt), cy + x * Math.sin(d.tilt) + y * Math.cos(d.tilt), d.size);
      }
      ctx.globalAlpha = 1;
    };
    const loop = (ms: number) => {
      draw(ms);
      frame = requestAnimationFrame(loop);
    };
    const resting = () => calm || !seen || behindRef.current || document.hidden;
    /** One frame, unless nobody can see it: `settle` draws it as it is by the time they can. */
    const once = () => {
      if (!behindRef.current) draw(4000);
    };
    const settle = () => {
      cancelAnimationFrame(frame);
      setStill(resting());
      if (resting()) once();
      else frame = requestAnimationFrame(loop);
    };
    settleRef.current = settle;
    movedRef.current = () => {
      if (resting()) once();
    };
    const sight = new IntersectionObserver(([entry]) => {
      seen = entry!.isIntersecting;
      settle();
    });
    sight.observe(host);
    const motionChanged = () => {
      calm = motion.matches;
      settle();
    };
    motion.addEventListener("change", motionChanged);
    document.addEventListener("visibilitychange", settle);
    settle();
    return () => {
      cancelAnimationFrame(frame);
      movedRef.current = () => {};
      settleRef.current = () => {};
      sight.disconnect();
      motion.removeEventListener("change", motionChanged);
      document.removeEventListener("visibilitychange", settle);
    };
  }, [camRef, movedRef, stageRef]);
  // Before the browser paints, so the map isn't seen a frame old as what covered it goes.
  useLayoutEffect(() => {
    if (behindRef.current === behind) return;
    behindRef.current = behind;
    settleRef.current();
  }, [behind]);
  return still;
}

/** Cortex grows with the cards, and more slowly than the space between hundreds of lights. */
export const orbScale = (k: number, cards: boolean) => (cards ? k : Math.min(1.7, k ** 0.35));
