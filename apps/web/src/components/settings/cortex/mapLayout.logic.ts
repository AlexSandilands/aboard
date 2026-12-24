// Where each machine sits around Cortex: cards fanned out below it while they fit, a constellation of lights after that.
export interface Spot {
  x: number;
  y: number;
}
export interface MapLayout {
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
}

/** Five or fewer in one arc below Cortex; more go up its sides as well, so no line runs behind another card. */
export function fan(count: number, width: number, adding = true): MapLayout {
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
  // Its name sits above it, so every line leaves from clear space below.
  const cy = 136;
  const floor = pairs > 0 ? 388 : 334;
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
    height: floor + 54,
    cx,
    cy,
    orb: 88,
    cell,
    spots: spots.slice(0, count),
    add: adding ? spots[count]! : null,
    pairs,
    places: total,
    rings: [],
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
export function narrowed(count: number, width: number): MapLayout {
  const l = fan(count, width, false);
  const down = Math.max(0, (tall(width) - l.height) / 2);
  return { ...l, height: l.height + down * 2, cy: l.cy + down, spots: l.spots.map((s) => ({ x: s.x, y: s.y + down })) };
}

export function constellation(count: number, width: number): MapLayout {
  const height = tall(width);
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
  let cell = 13;
  for (let gap = 46; gap >= 12; gap -= 1) {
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
  return { height, cx, cy, orb: 84, cell, spots, add: null, pairs: 0, places: count, rings };
}
