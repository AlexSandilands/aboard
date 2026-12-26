// What Cortex itself looks like: a living network, drawn with the map's own canvas right over the lines, and livelier the
// more agents are working. The web app draws it on a canvas; the pages without the web app take a still of it
// (still.ts).
import { noise } from "./sky.ts";

/** On the map, with its disc of light, or as the small icon beside its name. */
export type Core = "map" | "small";
export type Rgb = readonly [number, number, number];
interface Look {
  x: number;
  y: number;
  r: number;
  t: number;
  glow: Rgb;
  dark: boolean;
  busy: number;
}

const TAU = Math.PI * 2;
const WHITE: Rgb = [255, 255, 255];
const NIGHT: Rgb = [3, 5, 12];
const mix = (a: Rgb, b: Rgb, share: number): Rgb => [
  a[0] + (b[0] - a[0]) * share,
  a[1] + (b[1] - a[1]) * share,
  a[2] + (b[2] - a[2]) * share,
];
const ink = (c: Rgb, alpha = 1) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${alpha})`;

/** What the drawing uses of a canvas's 2D context, so that it can be drawn as SVG too (svgPen.ts). */
export interface Pen {
  /** A colour, or a gradient this pen made. */
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  globalAlpha: number;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
  setLineDash(segments: number[]): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  arc(x: number, y: number, r: number, from: number, to: number, back?: boolean): void;
  ellipse(x: number, y: number, rx: number, ry: number, turn: number, from: number, to: number): void;
  clip(): void;
  fill(): void;
  stroke(): void;
  createRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ): { addColorStop(at: number, colour: string): void };
}

function disc(ctx: Pen, x: number, y: number, r: number, stops: ReadonlyArray<[number, string]>, from = 0) {
  const g = ctx.createRadialGradient(x, y, from, x, y, r);
  for (const [at, colour] of stops) g.addColorStop(at, colour);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

// Points spread evenly over a ball, each joined to its nearest few.
const CELLS = Array.from({ length: 84 }, (_, i) => {
  const y = 1 - (2 * (i + 0.5)) / 84;
  const ring = Math.sqrt(1 - y * y);
  const a = i * 2.399963 + noise(i, 1) * 0.5;
  return { x: Math.cos(a) * ring, y, z: Math.sin(a) * ring };
});
const LINKS = CELLS.flatMap((p, i) =>
  CELLS.map((q, j) => ({ j, d: (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (p.z - q.z) ** 2 }))
    .filter((q) => q.j !== i)
    .sort((a, b) => a.d - b.d)
    .slice(0, 4)
    .filter((q) => q.j > i)
    .map((q) => [i, q.j] as const),
);

/** Half of the two thin orbits around the ball, each with a light going round. */
function orbits(ctx: Pen, { x, y, r, t, glow, dark }: Look, front: boolean) {
  for (const [far, flat, lean, speed, start] of [
    [1.62, 0.3, -0.42, 0.55, 0],
    [1.4, 0.26, 0.5, -0.7, 2],
  ] as const) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(lean);
    ctx.strokeStyle = ink(dark ? mix(glow, WHITE, 0.35) : glow, front ? 0.75 : 0.3);
    ctx.lineWidth = Math.max(0.6, r / 48);
    ctx.beginPath();
    ctx.ellipse(0, 0, r * far, r * far * flat, 0, front ? 0 : Math.PI, front ? Math.PI : TAU);
    ctx.stroke();
    const a = (((start + t * speed) % TAU) + TAU) % TAU;
    if (a < Math.PI === front && r > 24) {
      const at = { x: Math.cos(a) * r * far, y: Math.sin(a) * r * far * flat };
      disc(ctx, at.x, at.y, r * 0.2, [
        [0, ink(WHITE)],
        [0.22, ink(mix(glow, WHITE, dark ? 0.6 : 0.1), 0.95)],
        [0.4, ink(glow, 0.4)],
        [1, ink(glow, 0)],
      ]);
    }
    ctx.restore();
  }
}

/** A glass ball with a network turning inside it. Sparks run along its links. */
function small(ctx: Pen, look: Look) {
  const { x, y, r, glow, dark } = look;
  disc(ctx, x, y, r * 1.75, [
    [0, ink(glow, 0.5)],
    [0.55, ink(glow, dark ? 0.34 : 0.3)],
    [0.72, ink(glow, 0.1)],
    [1, ink(glow, 0)],
  ]);
  orbits(ctx, look, false);
  const deep = mix(glow, NIGHT, 0.8);
  disc(ctx, x, y, r, [
    [0, ink(mix(glow, NIGHT, 0.52))],
    [0.5, ink(mix(glow, NIGHT, 0.72))],
    [0.82, ink(deep)],
    [0.93, ink(mix(glow, NIGHT, 0.45))],
    [1, ink(mix(glow, WHITE, 0.25))],
  ]);
  network(ctx, look);
  // The glass: light from above, and a bright edge.
  disc(ctx, x - r * 0.3, y - r * 0.5, r * 0.46, [
    [0, ink(WHITE, 0.24)],
    [1, ink(WHITE, 0)],
  ]);
  ctx.lineWidth = Math.max(0.75, r / 46);
  ctx.strokeStyle = ink(mix(glow, WHITE, 0.55), 0.85);
  ctx.beginPath();
  ctx.arc(x, y, r - ctx.lineWidth / 2, 0, TAU);
  ctx.stroke();
  orbits(ctx, look, true);
}

/** Cells and the links between them, turning, with sparks along the links. */
function network(ctx: Pen, { x, y, r, t, glow, busy }: Look) {
  const turn = t * 0.16;
  const tilt = 0.42;
  const at = CELLS.map((p) => {
    const x1 = p.x * Math.cos(turn) + p.z * Math.sin(turn);
    const z1 = p.z * Math.cos(turn) - p.x * Math.sin(turn);
    const y1 = p.y * Math.cos(tilt) - z1 * Math.sin(tilt);
    const z2 = z1 * Math.cos(tilt) + p.y * Math.sin(tilt);
    const off = Math.hypot(x1, y1);
    // Clear in the middle, where the icon is.
    return {
      x: x + x1 * r * 0.93,
      y: y + y1 * r * 0.93,
      near: (z2 + 1) / 2,
      clear: Math.min(1, Math.max(0, (off - 0.36) / 0.24)),
    };
  });
  const tiny = r < 24;
  ctx.lineWidth = Math.max(0.5, r / 62);
  const light = mix(glow, WHITE, 0.45);
  LINKS.forEach(([i, j], n) => {
    if (tiny && n % 2) return;
    const p = at[i]!;
    const q = at[j]!;
    const alpha = (0.1 + 0.6 * ((p.near + q.near) / 2) ** 1.6) * Math.min(p.clear, q.clear);
    if (alpha < 0.02) return;
    ctx.strokeStyle = ink(light, alpha);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    ctx.stroke();
  });
  for (const p of at) {
    if (p.clear <= 0) continue;
    ctx.fillStyle = ink(mix(glow, WHITE, 0.7), (0.22 + 0.78 * p.near ** 1.5) * p.clear);
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(0.5, (r / 44) * (0.55 + p.near)), 0, TAU);
    ctx.fill();
  }
  const sparks = tiny ? 0 : 5 + Math.round(busy * 16);
  for (let s = 0; s < sparks; s++) {
    const beat = t * (0.9 + noise(s, 5) * 0.7) + noise(s, 6) * 9;
    const link = LINKS[Math.floor(noise(Math.floor(beat), s + 9) * LINKS.length)]!;
    const p = at[link[0]]!;
    const q = at[link[1]]!;
    const go = beat % 1;
    const seen = Math.sin(go * Math.PI) * Math.min(p.clear, q.clear) * (0.35 + 0.65 * ((p.near + q.near) / 2));
    if (seen < 0.03) continue;
    ctx.strokeStyle = ink(WHITE, seen * 0.75);
    ctx.lineWidth = Math.max(0.8, r / 38);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    ctx.stroke();
    disc(ctx, p.x + (q.x - p.x) * go, p.y + (q.y - p.y) * go, r * 0.13, [
      [0, ink(WHITE, seen)],
      [0.3, ink(light, seen * 0.7)],
      [1, ink(glow, 0)],
    ]);
  }
}

const GRAINS = Array.from({ length: 380 }, (_, i) => ({
  far: 1.18 + noise(i, 61) ** 1.4 * 1.6,
  start: noise(i, 62) * TAU,
  long: 0.12 + noise(i, 63) * 0.5,
  light: 0.25 + noise(i, 64) * 0.75,
  white: noise(i, 65),
}));

/** Half of a tilted disc of light going round: faster further in, and brighter on the side coming at you. */
function swirl(ctx: Pen, { x, y, r, t, glow, busy }: Look, dim: number, front: boolean, strength: number) {
  // Low enough to pass under the icon in the middle.
  const flat = 0.32;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-0.17);
  ctx.save();
  ctx.beginPath();
  ctx.rect(-r * 3, front ? 0 : -r * 3, r * 6, r * 3);
  ctx.clip();
  ctx.scale(1, flat);
  const g = ctx.createRadialGradient(0, 0, dim * 1.12, 0, 0, dim * 2.9);
  g.addColorStop(0, ink(mix(glow, WHITE, 0.75), 0.95 * strength));
  g.addColorStop(0.16, ink(mix(glow, WHITE, 0.3), 0.72 * strength));
  g.addColorStop(0.5, ink(glow, 0.3 * strength));
  g.addColorStop(1, ink(glow, 0));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, dim * 2.9, 0, TAU);
  ctx.arc(0, 0, dim * 1.12, 0, TAU, true);
  ctx.fill();
  ctx.restore();
  ctx.lineWidth = Math.max(0.6, r / 60);
  for (const s of GRAINS) {
    const a = s.start + (t * (0.55 + busy * 0.35)) / s.far ** 1.5;
    const mid = (((a + s.long / 2) % TAU) + TAU) % TAU;
    if (mid < Math.PI !== front) continue;
    const toward = 0.72 - 0.36 * Math.cos(mid);
    ctx.strokeStyle = ink(
      mix(glow, WHITE, 0.3 + s.white * 0.6),
      Math.min(1, s.light * toward * (1.25 - (s.far - 1.18) * 0.7)) * (0.35 + 0.65 * strength),
    );
    ctx.beginPath();
    ctx.ellipse(0, 0, dim * s.far, dim * s.far * flat, 0, a, a + s.long);
    ctx.stroke();
  }
  ctx.restore();
}

function rim(ctx: Pen, { x, y, r, glow }: Look, at: number) {
  ctx.strokeStyle = ink(mix(glow, WHITE, 0.88), 0.95);
  ctx.lineWidth = Math.max(0.8, r / 30);
  ctx.beginPath();
  ctx.arc(x, y, at * 1.015, 0, TAU);
  ctx.stroke();
}

/** The network's ball with a black hole's dark heart, bright edge and disc of light. */
function map(ctx: Pen, look: Look) {
  const { x, y, r, glow, dark } = look;
  const ball = r * 0.92;
  disc(ctx, x, y, r * 2.4, [
    [0, ink(glow, 0.4)],
    [0.38, ink(glow, dark ? 0.3 : 0.26)],
    [0.62, ink(glow, 0.08)],
    [1, ink(glow, 0)],
  ]);
  swirl(ctx, look, ball, false, 0.8);
  disc(ctx, x, y, ball * 1.34, [
    [0, ink(glow, 0)],
    [0.74, ink(mix(glow, WHITE, 0.6), 0.9)],
    [0.83, ink(mix(glow, WHITE, 0.15), 0.45)],
    [1, ink(glow, 0)],
  ]);
  disc(ctx, x, y, ball, [
    [0, ink(mix(NIGHT, glow, 0.2))],
    [0.6, ink(mix(NIGHT, glow, 0.07))],
    [0.86, ink(mix(NIGHT, glow, 0.16))],
    [1, ink(mix(NIGHT, glow, 0.62))],
  ]);
  network(ctx, { ...look, r: ball });
  rim(ctx, look, ball);
  swirl(ctx, look, ball, true, 0.55);
}

const LOOKS = { map, small };
export function drawCore(ctx: Pen, core: Core, look: Look) {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  LOOKS[core](ctx, core === "small" ? { ...look, r: look.r * 0.92 } : look);
  ctx.restore();
}
