/// <reference lib="dom" />
/** The film: which take is on screen when, how one gives way to the next, and what the captions say. */
import { CORTEX_AT, type Take, type TakeName } from "./takes.ts";

export const FRAME = { width: 1280, height: 720 };

/** The app's window at rest: its left, its top and its width. Under it is room for a line of text, clear of the app. */
export const WINDOW = { x: 80, y: 30, width: 1120 };

interface AppWindow {
  take: TakeName;
  frame: number;
  /** How far its middle is from where it rests, and its size next to that. */
  x: number;
  y: number;
  scale: number;
  alpha: number;
}

interface Map {
  take: TakeName;
  frame: number;
  alpha: number;
  /** How far from Cortex the map is seen, in pixels; all of it without. */
  reach?: number;
}

interface Word {
  text: string;
  /** The words that carry the line are white, and the others quieter. */
  strong: boolean;
  alpha: number;
  /** How far under its place it is, as a share of the line's height. */
  drop: number;
}

/** All there is to one frame of the film. */
export interface Picture {
  maps: Map[];
  window: AppWindow | null;
  caption: Word[];
  /** The map's search box, out of the take it is typed in. */
  search: { frame: number; alpha: number } | null;
  /** Light from Cortex as it takes the board in. */
  flash: number;
  end: { alpha: number; rise: number } | null;
}

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const mix = (a: number, b: number, share: number) => a + (b - a) * share;
const inOut = (p: number) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);
const out = (p: number) => 1 - (1 - p) ** 4;
/** How far along `t` is from `start` for `length` seconds. */
const along = (t: number, start: number, length: number) => clamp((t - start) / length);

/** When each scene starts, in seconds; the last is the end of the film. */
const AT = {
  board: 0,
  plan: 3,
  sail: 7.1,
  cortex: 12.4,
  machines: 15,
  many: 18,
  search: 21.3,
  end: 24.7,
  loop: 26.9,
  stop: 27.6,
};
export const LENGTH = AT.stop;

/**
 * The stretches of film the encoder takes on their own, each with colours of its own, by what is in them: the app;
 * space, whose soft glows need many colours; and a move through it, where nobody can tell a colour that is a little off
 * and exact ones cost the most.
 */
export const SCENES: readonly { from: number; look: "app" | "space" | "move" }[] = [
  { from: AT.board, look: "app" },
  { from: AT.plan, look: "app" },
  { from: AT.sail, look: "app" },
  { from: AT.cortex, look: "move" },
  { from: AT.cortex + 0.9, look: "space" },
  { from: AT.many, look: "space" },
  { from: AT.many + 1.5, look: "space" },
  { from: AT.end, look: "space" },
  { from: AT.loop, look: "app" },
];

/** What the captions say, the words that carry each first. */
const CAPTIONS = [
  { from: AT.loop + 0.05 - LENGTH, to: AT.plan, strong: "One board", rest: "for all your agents" },
  { from: AT.plan, to: AT.sail, strong: "Plans", rest: "tick off as they work" },
  { from: AT.sail, to: AT.cortex, strong: "Finish one,", rest: "Sail starts the next" },
  { from: AT.cortex + 0.4, to: AT.machines, strong: "One Cortex", rest: "holds your boards" },
  { from: AT.machines, to: AT.many, strong: "Your machines", rest: "run the agents" },
  { from: AT.many, to: AT.search, strong: "Connect a few,", rest: "or hundreds" },
  { from: AT.search, to: AT.end, strong: "Find", rest: "the ones you need" },
];

/** A line leaves at once, and the next one comes up word by word. */
function captionAt(t: number): Word[] {
  const LEAVE = 0.15;
  // The first line comes in at the end of the film, for the start of it.
  const now = t >= AT.loop ? t - LENGTH : t;
  const line = CAPTIONS.find((c) => now >= c.from && now < c.to);
  if (!line) return [];
  const gone = along(now, line.to - LEAVE, LEAVE);
  const words = [line.strong, line.rest].flatMap((part, i) =>
    part.split(" ").map((text) => ({ text, strong: i === 0 })),
  );
  return words.map((word, i) => {
    const come = out(along(now, line.from + 0.05 + i * 0.03, 0.45));
    return { ...word, alpha: Math.min(1, come * 1.4) * (1 - gone), drop: 0.32 * (1 - come) - 0.12 * gone };
  });
}

export function pictureAt(t: number, takes: Record<TakeName, Take>, fps: number): Picture {
  /** The take's frame `s` seconds into it, held at its end; `slow` shows every other one. */
  const frame = (take: TakeName, s: number, slow = false) => {
    const n = clamp(Math.round(s * fps), 0, takes[take].frames - 1);
    return slow ? n - (n % 2) : n;
  };
  const picture: Picture = { maps: [], window: null, caption: captionAt(t), search: null, flash: 0, end: null };
  const rest = { x: 0, y: 0, scale: 1, alpha: 1 };

  if (t < AT.sail) {
    picture.window = { ...rest, take: "board", frame: frame("board", t) };
  } else if (t < AT.cortex + 1.1) {
    picture.window = { ...rest, take: "sail", frame: frame("sail", t - AT.sail) };
  }

  // The board goes into Cortex.
  if (t >= AT.cortex && t < AT.many + 1.5) {
    const s = t - AT.cortex;
    picture.maps.push({ take: "few", frame: frame("few", s, true), alpha: along(s, 0, 0.5) });
    if (picture.window) {
      const go = inOut(along(s, 0, 1));
      const middle = WINDOW.y + ((WINDOW.width / takes.sail.width) * takes.sail.height) / 2;
      picture.window.x = (CORTEX_AT.x - FRAME.width / 2) * go;
      picture.window.y = (CORTEX_AT.y - middle) * go;
      picture.window.scale = mix(1, 0.04, go);
      picture.window.alpha = 1 - along(s, 0.8, 0.2);
    }
    picture.flash = along(s, 0.7, 0.2) * (1 - out(along(s, 0.9, 0.8)));
  }

  // The other machines light up around it, from the middle out.
  if (t >= AT.many && t < AT.end + 0.75) {
    const s = t - AT.many;
    const far = 1000;
    const grow = along(s, 0, 1.5);
    const close = inOut(along(t, AT.end, 0.6));
    const map: Map = {
      take: "many",
      frame: frame("many", s, grow === 1 && close === 0),
      alpha: 1 - along(t, AT.end + 0.4, 0.3),
    };
    if (grow < 1) map.reach = mix(60, far, inOut(grow) * 0.5 + grow * 0.5);
    if (close > 0) map.reach = mix(far, 60, close);
    picture.maps.push(map);
    const shown = along(t, AT.search - 0.2, 0.25) * (1 - along(t, AT.end - 0.1, 0.2));
    if (shown > 0) picture.search = { frame: map.frame, alpha: shown };
  }

  // The name, then the board again, onto the first frame.
  if (t >= AT.end + 0.7) {
    const come = out(along(t, AT.end + 0.7, 0.6));
    picture.end = { alpha: come * (1 - along(t, AT.loop, 0.2)), rise: 14 * (1 - come) };
  }
  if (t >= AT.loop) {
    const come = out(along(t, AT.loop + 0.15, AT.stop - AT.loop - 0.15));
    picture.window = { ...rest, take: "board", frame: 0, y: 26 * (1 - come), alpha: along(t, AT.loop + 0.15, 0.25) };
  }
  return picture;
}
