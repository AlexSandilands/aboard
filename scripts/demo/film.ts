/// <reference lib="dom" />
/** The film: which take is on screen when, where the camera is, and what the captions say. */
import type { Take, TakeName } from "./takes.ts";

export const FRAME = { width: 1280, height: 720 };

/** The part of a take that fills the frame, in the take's pixels: its left, its top and its width. */
interface Camera {
  x: number;
  y: number;
  w: number;
}

/** A take as a window in the frame, once it no longer fills it: its middle, its size next to full, its corners. */
interface Window {
  x: number;
  y: number;
  scale: number;
  radius: number;
  alpha: number;
  /** Shown round and soft instead, from 1 (all of it) to 0 (its middle), so that no edge of it is seen on space. */
  iris?: number;
}

export interface Layer {
  take: TakeName;
  frame: number;
  camera: Camera;
  window?: Window;
}

/** All there is to one frame of the film. */
export interface Picture {
  layers: Layer[];
  /** How dark the foot of the picture is, for the caption to be read on: over the app's cards, and over space. */
  shade: { app: number; space: number };
  caption: { text: string; alpha: number; rise: number } | null;
  /** The map's search box, larger, out of the take it is typed in. */
  search: { frame: number; alpha: number; rise: number } | null;
  flash: { x: number; y: number; alpha: number } | null;
  end: { alpha: number; scale: number; words: number } | null;
}

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const mix = (a: number, b: number, share: number) => a + (b - a) * share;
const inOut = (p: number) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);
const out = (p: number) => 1 - (1 - p) ** 3;
const into = (p: number) => p ** 3;
/** How far along `t` is from `start` for `length` seconds. */
const along = (t: number, start: number, length: number) => clamp((t - start) / length);
const between = (a: Camera, b: Camera, e: number): Camera => {
  // The width changes by the same share each frame, so a push looks even; the rest follows it.
  const w = a.w * (b.w / a.w) ** e;
  const p = Math.abs(b.w - a.w) < 0.01 ? e : (w - a.w) / (b.w - a.w);
  return { x: mix(a.x, b.x, p), y: mix(a.y, b.y, p), w };
};

/** When each scene starts, in seconds; the last is the end of the film. */
const AT = { board: 0, plan: 3.4, sail: 6.6, cortex: 11.7, many: 17.3, search: 20.9, end: 24.1, loop: 27, stop: 27.7 };
export const LENGTH = AT.stop;

/**
 * The stretches of film the encoder takes on their own, each with colours of its own, by what is in them: the app;
 * space, whose soft glows need many colours; a move through it, where nobody can tell a colour that is a little off and
 * exact ones cost the most; and lines on black, for which a few colours will do.
 */
export const SCENES: readonly { from: number; look: "app" | "space" | "move" | "lines" }[] = [
  { from: AT.board, look: "app" },
  { from: AT.plan, look: "app" },
  { from: AT.sail, look: "app" },
  { from: AT.cortex, look: "move" },
  { from: AT.cortex + 0.95, look: "space" },
  { from: AT.cortex + 2.3, look: "move" },
  { from: AT.cortex + 3.1, look: "space" },
  { from: AT.many - 0.5, look: "move" },
  { from: AT.many, look: "lines" },
  { from: AT.many + 1.6, look: "space" },
  { from: AT.end - 0.05, look: "move" },
  { from: AT.end + 0.55, look: "space" },
  { from: AT.loop, look: "move" },
];

/** What the captions say, and when. */
const CAPTIONS = [
  { from: AT.board - 1, to: AT.plan - 0.15, text: "One board for all your agents" },
  { from: AT.plan + 0.1, to: AT.sail - 0.15, text: "Plans tick off as they work" },
  { from: AT.sail + 0.1, to: AT.cortex - 0.1, text: "Finish one, Sail starts the next" },
  { from: AT.cortex + 0.7, to: AT.cortex + 2.6, text: "One Cortex holds your boards" },
  { from: AT.cortex + 3, to: AT.many - 0.5, text: "Your machines run the agents" },
  { from: AT.many + 1.1, to: AT.search - 0.1, text: "Connect a few, or hundreds" },
  { from: AT.search + 0.2, to: AT.end - 0.1, text: "Find the ones you need" },
];

const FADE = 0.25;

function captionAt(t: number): Picture["caption"] {
  const c = CAPTIONS.find((x) => t >= x.from && t < x.to);
  if (!c) return null;
  const come = out(along(t, c.from, FADE));
  const go = along(t, c.to - 0.15, 0.15);
  return { text: c.text, alpha: come * (1 - go), rise: 14 * (1 - come) };
}

/** The whole of a 16:9 take. */
const FULL: Camera = { x: 0, y: 0, w: 1600 };

export function pictureAt(t: number, takes: Record<TakeName, Take>, fps: number): Picture {
  const last = (take: TakeName) => takes[take].frames - 1;
  /** The take's frame `s` seconds into it, held at its end; `slow` shows every other one. */
  const frame = (take: TakeName, s: number, slow = false) => {
    const n = clamp(Math.round(s * fps), 0, last(take));
    return slow ? n - (n % 2) : n;
  };
  const picture: Picture = {
    layers: [],
    shade: { app: 1, space: 0 },
    caption: captionAt(t),
    search: null,
    flash: null,
    end: null,
  };

  if (t < AT.plan) {
    picture.layers.push({ take: "board", frame: frame("board", t), camera: FULL });
    return picture;
  }
  if (t < AT.sail) {
    const land = out(along(t, AT.plan, 0.3));
    const { width } = takes.plan;
    const wide: Camera = { x: 0, y: 0, w: width };
    picture.layers.push({
      take: "plan",
      frame: frame("plan", t - AT.plan),
      camera: between(wide, { x: 12, y: 2, w: width - 26 }, land),
    });
    return picture;
  }
  const epic: Camera = { x: 530, y: 50, w: 1064 };
  if (t < AT.cortex) {
    picture.layers.push({ take: "sail", frame: frame("sail", t - AT.sail), camera: epic });
    return picture;
  }
  const few = takes.few.marks;
  const orb = few.cortex!;
  const heart = { x: orb.x + orb.width / 2, y: orb.y + orb.height / 2 };
  const card = few.machine!;
  const box = takes.many.marks.machine!;
  // Where the two maps meet: the card in the middle, or as near to it as the first map's edges leave.
  const w = (takes.few.width * card.width) / MATCH;
  const meet: Camera = {
    x: clamp(card.x + card.width / 2 - w / 2, 0, takes.few.width - w),
    y: clamp(card.y + card.height / 2 - (w * 330) / 1280, 0, takes.few.height - (w * 9) / 16),
    w,
  };
  if (t < AT.many) {
    const s = t - AT.cortex;
    // Into the one machine at the end, until its card is as large and in the same place as its box in the next take.
    const push = inOut(along(t, AT.many - 0.5, 0.5));
    const close = meet;
    picture.layers.push({
      take: "few",
      // Every other frame is plenty for the lights, while the camera stands still.
      frame: frame("few", s, s < 2.2 || (s > 3.1 && push === 0)),
      camera: between({ x: 0, y: 0, w: 1280 }, close, push),
    });
    picture.shade = { app: 0, space: 1 - push };
    // The board pulls back into a window, and falls into Cortex.
    if (s < 1.15) {
      const back = inOut(along(s, 0, 0.45));
      const fall = into(along(s, 0.35, 0.75));
      picture.layers.push({
        take: "sail",
        frame: last("sail"),
        camera: between(epic, FULL, back),
        window: {
          x: mix(640, heart.x, fall),
          y: mix(360, heart.y, fall),
          scale: mix(1, 0.8, back) * mix(1, 0.03, fall),
          radius: 14 * back,
          alpha: 1 - along(s, 1, 0.12),
        },
      });
      picture.shade = { app: 1 - back, space: fall };
    }
    const flash = along(s, 1, 0.08) * (1 - out(along(s, 1.08, 0.5)));
    if (flash > 0) picture.flash = { ...heart, alpha: flash };
    return picture;
  }
  if (t < AT.loop) {
    const s = t - AT.many;
    const back = inOut(along(s, 0, 1.2));
    // How large a pixel of this map is next to one of the first, there.
    const zoom = box.width / card.width;
    // The take has the map's own bar over it, which stays out of the picture.
    const top = takes.many.marks.map!.y;
    const close: Camera = {
      x: box.x - (card.x - meet.x) * zoom,
      y: top + box.y - (card.y - meet.y) * zoom,
      w: meet.w * zoom,
    };
    const over = into(along(t, AT.end, 0.55));
    const seen: Layer = {
      take: "many",
      frame: frame("many", s, s > 1.3 && over === 0),
      camera: between(close, { x: 0, y: top, w: 1280 }, back),
    };
    if (over < 1) {
      picture.layers.push(seen);
      // It all gathers in the middle, where the name comes from.
      if (over > 0)
        seen.window = {
          x: 640,
          y: mix(360, MARK, over),
          scale: mix(1, 0.05, over),
          radius: 0,
          alpha: 1 - over ** 3,
          iris: 1 - over,
        };
    }
    picture.shade = { app: 0, space: back * (1 - over) };
    const typed = along(t, AT.search - 0.2, 0.3);
    if (typed > 0 && over === 0) {
      picture.search = {
        frame: seen.frame,
        alpha: out(typed) * (1 - along(t, AT.end - 0.15, 0.15)),
        rise: -16 * (1 - out(typed)),
      };
    }
    const come = along(t, AT.end + 0.4, 0.4);
    if (come > 0) picture.end = { alpha: come, scale: mix(0.7, 1, out(come)), words: out(along(t, AT.end + 0.6, 0.4)) };
    return picture;
  }
  // The board opens out of the mark, as it fell into Cortex, onto the first frame.
  const open = inOut(along(t, AT.loop, AT.stop - AT.loop));
  picture.end = { alpha: 1 - along(t, AT.loop + 0.05, 0.2), scale: 1, words: 1 - along(t, AT.loop, 0.2) };
  picture.layers.push({
    take: "board",
    frame: 0,
    camera: FULL,
    window: {
      x: 640,
      y: mix(MARK, 360, open),
      scale: mix(0.05, 1, open),
      radius: 14 * (1 - open),
      alpha: along(t, AT.loop + 0.12, 0.12),
    },
  });
  picture.shade = { app: open, space: 0 };
  picture.caption = { text: CAPTIONS[0]!.text, alpha: along(open, 0.6, 0.4), rise: 14 * (1 - open) };
  return picture;
}

/** How far down the middle of the mark on the end card is. */
const MARK = 238;
/** How wide the one machine's card is in the frame where the two maps meet. */
const MATCH = 290;
