// Where each machine sits around Cortex: cards fanned out below it while they fit, a constellation of lights after that.
export interface Spot {
  x: number;
  y: number;
}
export interface MapLayout {
  width: number;
  height: number;
  cx: number;
  cy: number;
  orb: number;
  /** The width of a card, or the room one light has to be clicked in. */
  cell: number;
  spots: Spot[];
  add: Spot | null;
  /** The cards at the start and end of `spots` that sit up beside Cortex. */
  pairs: number;
  /** How many places the cards share, with the one for adding a machine. */
  places: number;
  /** The orbits the lights sit on. */
  rings: Spot[];
  /** How far in every light has room to be a box. */
  boxesAt: number;
}

/** Where the map is seen from: how far in, and where its corner is on screen. */
export interface Camera {
  k: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

/** The map from the start: all of it, in the middle of the view. Cards don't grow past half as big again. */
export function homeFor(l: Size, view: Size, cards: boolean): Camera {
  const k = Math.min(view.width / l.width, view.height / l.height, cards ? 1.5 : Infinity);
  return { k, x: (view.width - l.width * k) / 2, y: (view.height - l.height * k) / 2 };
}

/**
 * What to lay the map out for where only the large one is shown, as on a phone: the view's own shape, but never so small
 * that the cards run into each other. The camera then takes it all in.
 */
export function roomFor(view: Size): Size {
  const width = Math.max(560, view.width);
  return { width, height: Math.max(420, Math.round((view.height * width) / view.width)) };
}

export interface Zoom {
  min: number;
  max: number;
}
/**
 * How far out and in the map goes: cards stay about their size, lights go on until they are boxes. `fit` is how far in
 * all of it is, so a zoom means the same in the large map; `beside` is that in what the settings leave of the room, which
 * it always reaches. The boxes keep their size whatever `fit` is, so they are in reach also where all of it is shrunk to
 * fit, as on a phone.
 */
export const zoomLimits = (l: Pick<MapLayout, "boxesAt">, cards: boolean, fit = 1, beside = fit): Zoom =>
  cards
    ? { min: Math.min(0.6 * fit, beside), max: 2 * fit }
    : { min: Math.min(0.7 * fit, beside), max: l.boxesAt * 1.35 * Math.max(1, fit) };

/** What the map was drawn of, and in: `of` is what the user chose to see. */
export interface Drawn {
  of: string;
  /** The layout's own size. */
  map: Size;
  /** The room it is seen in. */
  view: Size;
  home: Camera;
}

export const sameSize = (a: Size, b: Size) => a.width === b.width && a.height === b.height;

/**
 * The camera for a map drawn again. Something else the user chose to see starts over. Otherwise machines came, went or
 * changed, also from lights into cards or back, or the map has another room, as when it opens large: it stays as far in,
 * next to all of it, as the map now goes, with the same middle.
 */
export function cameraFor(camera: Camera, was: Drawn | null, is: Drawn, { min, max }: Zoom): Camera {
  if (was?.of !== is.of) return is.home;
  const k = Math.min(max, Math.max(min, (camera.k / was.home.k) * is.home.k));
  if (k === camera.k && sameSize(was.map, is.map) && sameSize(was.view, is.view)) return camera;
  const along = (at: number, side: keyof Size) =>
    is.view[side] / 2 - ((was.view[side] / 2 - at) / camera.k / was.map[side]) * is.map[side] * k;
  return { k, x: along(camera.x, "width"), y: along(camera.y, "height") };
}

/** The camera with a spot at `middle`, as far in as the map goes: worked out at another zoom, it would land beside it. */
export function cameraOn(spot: Spot, k: number, middle: Spot, { min, max }: Zoom): Camera {
  const to = Math.min(max, Math.max(min, k));
  return { k: to, x: middle.x - spot.x * to, y: middle.y - spot.y * to };
}

/** What the user had in view before the settings covered some of it: all of the map, wherever that is now, or a place. */
export type Before = "home" | Camera;

/**
 * The camera once the settings cover more or less of the room (`covered`, before and now). Opening them moves nothing;
 * closing them goes back to what was in view (`before`), as a machine may have moved out from under them since. Null when
 * the user has moved the map themselves. Never further out than it goes now.
 */
export function cameraBeside(
  camera: Camera,
  before: Before | null,
  covered: { was: number; is: number },
  home: Camera,
  min: number,
): Camera {
  const next = before !== null && covered.is < covered.was ? before : camera;
  return next === "home" || next.k < min ? home : next;
}

/** A light close in, where it is a box. */
export const BOX = { width: 150, height: 52 };
/** Whether the lights are boxes this far in; a little early, so a zoom that stops just short still shows them. */
export const boxed = (l: MapLayout, k: number) => k >= l.boxesAt * 0.98;

/**
 * Five or fewer in one arc below Cortex; more go up its sides as well, so no line runs behind another card. In the
 * middle where there is more height than they take. */
export function fan(count: number, width: number, adding = true, room = 0): MapLayout {
  const total = Math.max(1, count + (adding ? 1 : 0));
  const cell = width >= 780 ? 150 : 138;
  const perRow = Math.max(2, Math.min(5, Math.floor((width - 12) / (cell + 10))));
  let bottom = total;
  if (total > perRow) {
    bottom = perRow % 2 === total % 2 ? perRow : perRow - 1;
    while ((total - bottom) / 2 > 3) bottom += 2;
  }
  const pairs = (total - bottom) / 2;
  const cx = width / 2;
  const needs = pairs > 0 ? 442 : 388;
  const height = Math.max(room, needs);
  const down = (height - needs) / 2;
  // Its name sits above it, so every line leaves from clear space below.
  const cy = 136 + down;
  const floor = needs - 54 + down;
  const side = width / 2 - cell / 2 - 14;
  const step = Math.min(cell + (bottom < 5 ? 26 : 14), (width - 20 - cell) / Math.max(1, bottom - 1));
  const row = Array.from({ length: bottom }, (_, i) => {
    const off = i - (bottom - 1) / 2;
    // The outer cards sit a little higher: an arc around Cortex.
    const lift = bottom > 1 ? (Math.abs(off) / ((bottom - 1) / 2)) ** 2 * (pairs > 0 ? 58 : bottom > 3 ? 34 : 20) : 0;
    return { x: cx + off * step, y: floor - lift };
  });
  const highest = row[0]!.y - 88;
  const up = Array.from({ length: pairs }, (_, i) => ({ x: side - i * 6, y: highest - (pairs - 1 - i) * 88 }));
  const spots = [
    ...up.map((p) => ({ x: cx - p.x, y: p.y })),
    ...row,
    ...up.map((p) => ({ x: cx + p.x, y: p.y })).reverse(),
  ];
  return {
    width,
    height,
    cx,
    cy,
    orb: 88,
    cell,
    spots: spots.slice(0, count),
    add: adding ? spots[count]! : null,
    pairs,
    places: total,
    rings: [],
    boxesAt: 1,
  };
}

export interface Curve {
  a: Spot;
  b: Spot;
  end: Spot;
  port: boolean;
}
/** A machine's line, in the map's own measures: a card's lands square on it, a light's is straight. */
export function curveTo(l: MapLayout, i: number, cards: boolean): Curve {
  const spot = l.spots[i]!;
  const dx = spot.x - l.cx;
  if (!cards) {
    const dy = spot.y - l.cy;
    return {
      a: { x: l.cx + dx / 3, y: l.cy + dy / 3 },
      b: { x: l.cx + (dx * 2) / 3, y: l.cy + (dy * 2) / 3 },
      end: spot,
      port: false,
    };
  }
  // A card up beside Cortex is met in the middle of its near side.
  if (i < l.pairs || i >= l.places - l.pairs) {
    const end = { x: spot.x - (Math.sign(dx) * l.cell) / 2, y: spot.y };
    const across = end.x - l.cx;
    return {
      a: { x: l.cx + across * 0.42, y: l.cy + (end.y - l.cy) * 0.12 },
      b: { x: l.cx + across * 0.52, y: end.y },
      end,
      port: true,
    };
  }
  const dy = spot.y - l.cy;
  // The row's outer cards sit under those, so they are met on the near side too, from round the inside of the column.
  if (l.pairs > 0 && (i === l.pairs || i === l.places - l.pairs - 1) && Math.abs(dx) > l.cell) {
    const end = { x: spot.x - (Math.sign(dx) * l.cell) / 2, y: spot.y };
    const across = end.x - l.cx;
    return {
      a: { x: l.cx + across * 0.53, y: l.cy + dy * 0.28 },
      b: { x: end.x - Math.sign(dx) * 45, y: end.y },
      end,
      port: true,
    };
  }
  // Every other card is met in the middle of its top, from straight above.
  const end = { x: spot.x, y: spot.y - 26 };
  const down = end.y - l.cy;
  const out = Math.min(1, Math.abs(dx) / (l.cell * 2.2));
  return {
    a: { x: l.cx + dx * (0.3 + out * 0.42), y: l.cy + down * (0.62 - out * 0.42) },
    b: { x: end.x, y: end.y - down * (0.42 + out * 0.12) },
    end,
    port: true,
  };
}

const jitter = (i: number, salt: number) => {
  const v = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453;
  return (v - Math.floor(v)) * 2 - 1;
};

const tall = (width: number) => Math.round(Math.min(520, Math.max(420, width * 0.6)));

/** What a filter leaves, once it is few enough for cards: in the middle of a map that stays as tall as it was. */
export function narrowed(count: number, width: number, height = tall(width)): MapLayout {
  return fan(count, width, false, height);
}

export function constellation(count: number, width: number, height = tall(width)): MapLayout {
  const cx = width / 2;
  const cy = height / 2;
  const inner = { x: Math.min(170, width * 0.24), y: 124 };
  const outer = { x: cx - 32, y: height / 2 - 34 };
  const ringsOf = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const t = n === 1 ? 0.6 : i / (n - 1);
      return { x: inner.x + (outer.x - inner.x) * t, y: inner.y + (outer.y - inner.y) * t };
    });
  const around = (r: Spot) => Math.PI * (3 * (r.x + r.y) - Math.sqrt((3 * r.x + r.y) * (r.x + 3 * r.y)));
  let rings = ringsOf(2);
  let cell = 4;
  for (let gap = 46; gap >= 4; gap -= 1) {
    const n = Math.max(1, Math.min(9, 1 + Math.floor((outer.y - inner.y) / (gap * 0.72))));
    const tried = ringsOf(n);
    if (tried.reduce((sum, r) => sum + Math.floor(around(r) / gap), 0) >= count) {
      rings = tried;
      cell = gap;
      break;
    }
  }
  const whole = rings.reduce((sum, r) => sum + around(r), 0);
  const spots: Spot[] = [];
  let left = count;
  rings.forEach((r, k) => {
    const n = k === rings.length - 1 ? left : Math.min(left, Math.round((count * around(r)) / whole));
    left -= n;
    // Even steps along the ellipse, not of its angle, or they bunch up at its ends.
    const steps = 360;
    const at = (i: number) => ({
      x: Math.cos((i / steps) * 2 * Math.PI) * r.x,
      y: Math.sin((i / steps) * 2 * Math.PI) * r.y,
    });
    const along = [0];
    for (let i = 1; i <= steps; i++)
      along.push(along[i - 1]! + Math.hypot(at(i).x - at(i - 1).x, at(i).y - at(i - 1).y));
    let j = 0;
    for (let i = 0; i < n; i++) {
      const want = (((i + (k % 2) / 2 + k * 0.31) % n) / n) * along[steps]!;
      if (along[j]! > want) j = 0;
      while (along[j + 1]! < want) j++;
      const p = at(j + (want - along[j]!) / (along[j + 1]! - along[j]!));
      const id = spots.length;
      spots.push({ x: cx + p.x + jitter(id, 1) * cell * 0.2, y: cy + p.y + jitter(id, 2) * cell * 0.2 });
    }
  });
  // The room between the closest two decides, not the usual step: boxes may touch neither beside nor above each other.
  let boxesAt = (BOX.width + 14) / cell;
  spots.forEach((a, i) => {
    for (let j = i + 1; j < spots.length; j++) {
      const b = spots[j]!;
      const apart = Math.min((BOX.width + 8) / Math.abs(a.x - b.x), (BOX.height + 8) / Math.abs(a.y - b.y));
      if (apart > boxesAt) boxesAt = apart;
    }
  });
  return { width, height, cx, cy, orb: 84, cell, spots, add: null, pairs: 0, places: count, rings, boxesAt };
}

/** The part of a line that shows, from 0 at Cortex to 1 at the machine. */
export interface Stretch {
  from: number;
  to: number;
}
/**
 * What shows of each light's line while they are boxes: from the last other box in its way to the edge of its own, so
 * none runs behind a box. `from` is 0 where nothing is in the way.
 */
export function clearStretches(l: MapLayout, k: number): Stretch[] {
  const w = BOX.width / 2 / k;
  const h = BOX.height / 2 / k;
  const gap = 3 / k;
  const reach = Math.hypot(w + gap, h + gap);
  const at = l.spots.map((s) => ({ x: s.x - l.cx, y: s.y - l.cy }));
  return at.map((d, i) => {
    const far = Math.hypot(d.x, d.y);
    let from = 0;
    at.forEach((p, j) => {
      // Most are nowhere near the line.
      if (j === i || Math.abs(d.x * p.y - d.y * p.x) > reach * far) return;
      const across = [(p.x - w - gap) / d.x, (p.x + w + gap) / d.x];
      const down = [(p.y - h - gap) / d.y, (p.y + h + gap) / d.y];
      const enter = Math.max(Math.min(...across), Math.min(...down));
      const leave = Math.min(Math.max(...across), Math.max(...down));
      if (enter < leave && enter < 1 && leave > from) from = leave;
    });
    return { from, to: 1 - Math.min(w / Math.abs(d.x), h / Math.abs(d.y)) };
  });
}

/** The machine the Tab key stops at: the picked one, or the first the search and filter leave lit. */
export const tabStop = (lit: readonly boolean[], picked: number): number =>
  lit[picked] ? picked : Math.max(0, lit.indexOf(true));

/** Where an arrow key goes from a machine, lit or not: the next lit one that way, round the end. */
export function nextStop(lit: readonly boolean[], from: number, by: number): number {
  for (let i = 1; i <= lit.length; i++) {
    const at = (from + by * i + lit.length * i) % lit.length;
    if (lit[at]) return at;
  }
  return from;
}

/** The light a point on the map is for: the closest, as the places to click them overlap where they sit close together. */
export function nearestSpot(spots: readonly Spot[], { x, y }: Spot): number {
  let best = -1;
  let least = Infinity;
  spots.forEach((s, i) => {
    const far = (s.x - x) ** 2 + (s.y - y) ** 2;
    if (far < least) [best, least] = [i, far];
  });
  return best;
}
