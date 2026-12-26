import { describe, expect, it } from "vitest";
import { PANEL } from "./largeMap.logic";
import { CARDS_UP_TO } from "./machines.logic";
import {
  BOX,
  boxed,
  type Camera,
  cameraBeside,
  cameraFor,
  cameraOn,
  type Drawn,
  homeFor,
  roomFor,
  zoomLimits,
  clearStretches,
  constellation,
  curveTo,
  fan,
  type MapLayout,
  narrowed,
  nearestSpot,
  nextStop,
  type Size,
  type Spot,
  tabStop,
} from "./mapLayout.logic";

const CARD_HALF_HEIGHT = 26;

/** Points along machine `i`'s line, as the canvas draws it. */
function lineOf(l: MapLayout, i: number, points: number): Spot[] {
  const c = curveTo(l, i, true);
  return Array.from({ length: points + 1 }, (_, s) => {
    const q = s / points;
    const u = 1 - q;
    const on = (from: number, a: number, b: number, end: number) =>
      u ** 3 * from + 3 * u * u * q * a + 3 * u * q * q * b + q ** 3 * end;
    return { x: on(l.cx, c.a.x, c.b.x, c.end.x), y: on(l.cy, c.a.y, c.b.y, c.end.y) };
  });
}

const side = (a: Spot, b: Spot, c: Spot) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
const cross = (p: Spot, q: Spot, r: Spot, s: Spot) =>
  side(p, q, r) !== side(p, q, s) && side(r, s, p) !== side(r, s, q);

function faults(l: MapLayout, width: number): string[] {
  const cards = [...l.spots, ...(l.add ? [l.add] : [])];
  const lines = l.spots.map((_, i) => lineOf(l, i, 60));
  const said: string[] = [];
  cards.forEach((a, i) => {
    if (a.x - l.cell / 2 < 4 || a.x + l.cell / 2 > width - 4) said.push(`card ${i} is cut off at the side`);
    if (a.y - CARD_HALF_HEIGHT < 4 || a.y + CARD_HALF_HEIGHT > l.height - 4) said.push(`card ${i} is cut off`);
    cards.slice(i + 1).forEach((b, j) => {
      if (Math.abs(a.x - b.x) < l.cell + 4 && Math.abs(a.y - b.y) < 56) said.push(`cards ${i} and ${i + 1 + j} touch`);
    });
    lines.forEach((line, j) => {
      const behind = line.some(
        (p) => Math.abs(p.x - a.x) < l.cell / 2 + 2 && Math.abs(p.y - a.y) < CARD_HALF_HEIGHT + 2,
      );
      if (i !== j && behind) said.push(`line ${j} runs behind card ${i}`);
    });
  });
  // All of them start in Cortex, so they may meet under it.
  const free = (p: Spot) => Math.hypot(p.x - l.cx, p.y - l.cy) > l.orb / 2 + 6;
  lines.forEach((a, i) =>
    lines.slice(i + 1).forEach((b, j) => {
      const met = a.some(
        (p, s) => s > 0 && free(a[s - 1]!) && b.some((q, t) => t > 0 && cross(a[s - 1]!, p, b[t - 1]!, q)),
      );
      if (met) said.push(`lines ${i} and ${i + 1 + j} cross`);
    }),
  );
  return said;
}

describe("the map's cards", () => {
  it("never touch, and no line crosses another or runs behind a card, at any number and width", () => {
    const wrong: string[] = [];
    for (let width = 560; width <= 1100; width += 60) {
      for (let count = 1; count <= CARDS_UP_TO; count++) {
        for (const l of [fan(count, width), narrowed(count, width)]) {
          wrong.push(...faults(l, width).map((fault) => `${count} at ${width}: ${fault}`));
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("leave a place for adding a machine, but not among what a filter found", () => {
    expect(fan(4, 800)).toMatchObject({ places: 5 });
    expect(fan(4, 800).add).not.toBeNull();
    expect(narrowed(4, 800).add).toBeNull();
    // As tall as the constellation it was, so the page doesn't jump while somebody types.
    expect(narrowed(2, 800).height).toBe(constellation(40, 800).height);
  });
});

describe("the constellation", () => {
  it("has a place on the map for every machine, clear of Cortex, however many", () => {
    for (const count of [9, 40, 400, 1000]) {
      const l = constellation(count, 846);
      expect(l.spots).toHaveLength(count);
      const off = l.spots.filter(
        (s) => s.x < 0 || s.x > 846 || s.y < 0 || s.y > l.height || Math.hypot(s.x - l.cx, s.y - l.cy) < l.orb / 2,
      );
      expect(off).toEqual([]);
    }
  });

  it("puts the same machines in the same places every time", () => {
    expect(constellation(40, 846)).toEqual(constellation(40, 846));
  });

  it("close in, has boxes that never touch and lines that never run behind another one", () => {
    const wrong: string[] = [];
    for (const width of [560, 700, 846, 1100]) {
      for (const count of [9, 20, 40, 80, 150, 400, 1000]) {
        const l = constellation(count, width);
        // As far in as the map goes, and as far out as the lights are boxes.
        for (const k of [l.boxesAt * 0.98, l.boxesAt * 1.35]) {
          const where = `${count} at ${width}, ${k.toFixed(1)} times`;
          const inside = (p: Spot, s: Spot) =>
            Math.abs(p.x - s.x) * k < BOX.width / 2 && Math.abs(p.y - s.y) * k < BOX.height / 2;
          const lines = clearStretches(l, k);
          l.spots.forEach((s, i) => {
            const { from, to } = lines[i]!;
            const d = { x: s.x - l.cx, y: s.y - l.cy };
            const line = Array.from({ length: 41 }, (_, n) => from + ((to - from) * n) / 40).map((q) => ({
              x: l.cx + d.x * q,
              y: l.cy + d.y * q,
            }));
            const box = Math.hypot(BOX.width, BOX.height) / 2 / k;
            for (let j = 0; j < l.spots.length; j++) {
              if (i === j) continue;
              const o = l.spots[j]!;
              if (Math.abs(s.x - o.x) * k < BOX.width && Math.abs(s.y - o.y) * k < BOX.height)
                wrong.push(`${where}: boxes ${i} and ${j} touch`);
              // A box further from the line than its own corners can't be on it.
              const off = Math.abs(d.x * (o.y - l.cy) - d.y * (o.x - l.cx)) / Math.hypot(d.x, d.y);
              if (off < box && from < to && line.some((p) => inside(p, o)))
                wrong.push(`${where}: line ${i} runs behind box ${j}`);
            }
          });
        }
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });

  it("draws a line whole where nothing is in its way, up to its own box", () => {
    const l = constellation(9, 846);
    const [first] = clearStretches(l, l.boxesAt);
    expect(first!.from).toBe(0);
    expect(first!.to).toBeGreaterThan(0.5);
    expect(first!.to).toBeLessThan(1);
  });

  it("keeps 400 lights far enough apart to be told apart", () => {
    const { spots } = constellation(400, 846);
    const nearest = Math.min(
      ...spots.map((a, i) => Math.min(...spots.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y)), Infinity)),
    );
    expect(nearest).toBeGreaterThan(5);
  });
});

describe("pointing at a light", () => {
  it("means that light at its centre and a little beside it, however close the next one is", () => {
    for (const width of [560, 846]) {
      const { spots } = constellation(400, width);
      const wrong = spots.filter((s, i) => {
        const closest = Math.min(...spots.map((o) => (o === s ? Infinity : Math.hypot(o.x - s.x, o.y - s.y))));
        const by = closest * 0.49;
        return [s, { x: s.x + by, y: s.y }, { x: s.x, y: s.y - by }].some((p) => nearestSpot(spots, p) !== i);
      });
      expect(wrong).toEqual([]);
    }
  });
});

describe("the keyboard on the map", () => {
  const lit = [false, true, false, false, true];

  it("stops at the picked machine, or the first one that matches", () => {
    expect(tabStop(lit, 4)).toBe(4);
    expect(tabStop(lit, 2)).toBe(1);
    expect(tabStop(lit, -1)).toBe(1);
    expect(tabStop([false, false], 1)).toBe(0);
  });

  it("goes to the next match either way, also from a machine that doesn't match", () => {
    expect(nextStop(lit, 1, 1)).toBe(4);
    expect(nextStop(lit, 4, 1)).toBe(1);
    expect(nextStop(lit, 1, -1)).toBe(4);
    expect(nextStop(lit, 2, 1)).toBe(4);
    expect(nextStop(lit, 2, -1)).toBe(1);
    expect(nextStop([false, false], 1, 1)).toBe(1);
  });
});

describe("the camera when the map is drawn again", () => {
  /** The map of `count` machines with what the user chose, as it is drawn: on the page, or in a large view of it. */
  const map = (
    count: number,
    { of = "working ", width = 1000, view }: { of?: string; width?: number; view?: Size } = {},
  ) => {
    const cards = count <= CARDS_UP_TO;
    const layout = cards ? narrowed(count, width) : constellation(count, width);
    const seen = view ?? { width, height: layout.height };
    const home = homeFor(layout, seen, cards);
    const is: Drawn = { of, map: layout, view: seen, home };
    return { is, zoom: zoomLimits(layout, cards, home.k) };
  };
  /** What part of the map, along and down, is in the middle of the view. */
  const middle = ({ k, x, y }: Camera, { map: l, view }: Drawn) => [
    (view.width / 2 - x) / k / l.width,
    (view.height / 2 - y) / k / l.height,
  ];
  const start = { k: 1, x: 0, y: 0 };
  const close = (a: Camera, b: Camera) => {
    expect(a.k).toBeCloseTo(b.k);
    expect(a.x).toBeCloseTo(b.x);
    expect(a.y).toBeCloseTo(b.y);
  };

  it("starts with all of the map, which on the page is as big as its room", () => {
    expect(map(40).is.home).toEqual(start);
    // Half as big again at most, for cards, and in the middle.
    const { map: l, home } = map(3, { view: { width: 2400, height: 1300 } }).is;
    expect(home).toEqual({ k: 1.5, x: (2400 - 1500) / 2, y: (1300 - l.height * 1.5) / 2 });
  });

  it("stays at the start, and keeps its zoom and what is in the middle elsewhere", () => {
    const [wide, narrow] = [map(40), map(40, { width: 700 })];
    close(cameraFor(start, wide.is, narrow.is, narrow.zoom), start);
    const seen = { k: 3, x: 500 - 200 * 3, y: 260 - 104 * 3 };
    const after = cameraFor(seen, wide.is, narrow.is, narrow.zoom);
    expect(after.k).toBe(3);
    middle(after, narrow.is).forEach((at, i) => expect(at).toBeCloseTo(middle(seen, wide.is)[i]!));
  });

  it("opens large and closes again where it was, at the start, moved and as far in as it goes", () => {
    for (const count of [3, 40, 200]) {
      for (const view of [
        { width: 1280, height: 750 },
        { width: 2560, height: 1390 },
        { width: 800, height: 1000 },
      ]) {
        const [page, large] = [map(count), map(count, { view })];
        close(cameraFor(start, page.is, large.is, large.zoom), large.is.home);
        for (const k of [1, page.zoom.max]) {
          const seen = { k, x: 500 - 430 * k, y: 200 - 260 * k };
          const opened = cameraFor(seen, page.is, large.is, large.zoom);
          middle(opened, large.is).forEach((at, i) => expect(at).toBeCloseTo(middle(seen, page.is)[i]!));
          close(cameraFor(opened, large.is, page.is, page.zoom), seen);
        }
      }
    }
  });

  it("keeps its place as the last machine more than fits as cards goes, and as one comes", () => {
    const [lights, cards] = [map(CARDS_UP_TO + 1), map(CARDS_UP_TO)];
    const k = lights.zoom.max;
    expect(k).toBeGreaterThan(cards.zoom.max);
    const seen = { k, x: 500 - 300 * k, y: 200 - 150 * k };
    const inCards = cameraFor(seen, lights.is, cards.is, cards.zoom);
    // No further in than cards go.
    expect(inCards.k).toBe(cards.zoom.max);
    const [along, down] = middle(seen, lights.is);
    expect(middle(inCards, cards.is)[0]).toBeCloseTo(along!);
    expect(middle(inCards, cards.is)[1]).toBeCloseTo(down!);

    const back = cameraFor(inCards, cards.is, lights.is, lights.zoom);
    expect(back.k).toBe(inCards.k);
    expect(middle(back, lights.is)[0]).toBeCloseTo(along!);
    expect(middle(back, lights.is)[1]).toBeCloseTo(down!);
  });

  it("starts over when the user chooses to see something else", () => {
    const [working, all] = [map(12), map(12, { of: "" })];
    expect(cameraFor({ k: 3, x: -400, y: -200 }, working.is, all.is, all.zoom)).toEqual(start);
  });
});

describe("all of the map beside the settings", () => {
  it.each([
    ["a tablet", { width: 768, height: 970 }, 3],
    ["a tablet", { width: 768, height: 970 }, 200],
    ["a phone on its side", { width: 844, height: 340 }, 200],
    ["a laptop", { width: 1280, height: 750 }, 200],
  ] as const)("can be reached on %s", (_, view, count) => {
    const cards = count <= CARDS_UP_TO;
    const layout = cards ? fan(count, 700) : constellation(count, 700);
    const home = homeFor(layout, view, cards);
    const beside = homeFor(layout, { ...view, width: view.width - PANEL }, cards);
    const { min, max } = zoomLimits(layout, cards, home.k, beside.k);
    expect(min).toBeLessThanOrEqual(beside.k);
    expect(max).toBeGreaterThan(home.k);
    expect(beside.x + layout.width * beside.k).toBeLessThanOrEqual(view.width - PANEL + 0.01);
    // With nothing covered it goes no further out than before.
    expect(zoomLimits(layout, cards, home.k).min).toBeCloseTo((cards ? 0.6 : 0.7) * home.k);
  });
});

describe("opening large with the settings beside it, and closing both", () => {
  const page = { width: 860, height: 470 };
  it.each([
    [1280, 750, 3],
    [1440, 850, 3],
    [1440, 850, 200],
    [1920, 1030, 3],
    [1920, 1030, 200],
  ])("leaves all of the map seen, at %i x %i with %i machines", (width, height, count) => {
    const cards = count <= CARDS_UP_TO;
    const layout = cards ? fan(count, page.width) : constellation(count, page.width);
    const large = { width, height };
    const home = homeFor(layout, large, cards);
    const beside = homeFor(layout, { width: width - PANEL, height }, cards);
    const { min } = zoomLimits(layout, cards, home.k);
    const closed = cameraBeside(beside, "home", { was: PANEL, is: 0 }, home, min);
    expect(closed).toEqual(home);
    const drawn = (view: typeof page) => ({ of: "", map: layout, view, home: homeFor(layout, view, cards) });
    const back = cameraFor(closed, drawn(large), drawn(page), zoomLimits(layout, cards, drawn(page).home.k));
    expect(back.k).toBeCloseTo(drawn(page).home.k);
    expect(back.x).toBeCloseTo(drawn(page).home.x);
    expect(back.y).toBeCloseTo(drawn(page).home.y);
  });
  it("goes back to the place the user had, also on the page, after a machine moved out from under them", () => {
    const layout = constellation(200, page.width);
    const large = { width: 1440, height: 850 };
    const drawn = (view: typeof page) => ({ of: "", map: layout, view, home: homeFor(layout, view, false) });
    const zoom = (view: typeof page) => zoomLimits(layout, false, drawn(view).home.k);
    // Zoomed in and dragged, with a machine at the right picked.
    const seen = { k: 4, x: -700, y: -500 };
    const cleared = cameraOn(layout.spots[0]!, seen.k, { x: (large.width - PANEL) / 2, y: 425 }, zoom(large));
    expect(cleared).not.toEqual(seen);
    const { home } = drawn(large);
    expect(cameraBeside(cleared, seen, { was: PANEL, is: 0 }, home, zoom(large).min)).toBe(seen);
    // The window closed with them open: what to go back to is first put in the page's room.
    const onPage = cameraFor(seen, drawn(large), drawn(page), zoom(page));
    const moved = cameraFor(cleared, drawn(large), drawn(page), zoom(page));
    const closed = cameraBeside(moved, onPage, { was: PANEL, is: 0 }, drawn(page).home, zoom(page).min);
    expect(closed).toBe(onPage);
    expect((page.width / 2 - closed.x) / closed.k).toBeCloseTo((large.width / 2 - seen.x) / seen.k);
  });
  it("moves nothing when they open, or once the user has moved it", () => {
    const [camera, home] = [
      { k: 1, x: 5, y: 6 },
      { k: 0.8, x: 0, y: 0 },
    ];
    expect(cameraBeside(camera, "home", { was: 0, is: PANEL }, home, 0.5)).toBe(camera);
    expect(cameraBeside(camera, null, { was: PANEL, is: 0 }, home, 0.5)).toBe(camera);
    expect(cameraBeside({ ...camera, k: 0.4 }, null, { was: PANEL, is: 0 }, home, 0.5)).toBe(home);
  });
});

describe("the room of a phone's map", () => {
  it("has the phone's shape, and is wide enough for cards that don't touch", () => {
    const phone = { width: 390, height: 720 };
    const room = roomFor(phone);
    expect(room.width / room.height).toBeCloseTo(phone.width / phone.height, 2);
    for (let count = 1; count <= CARDS_UP_TO; count++) {
      const l = fan(count, room.width, true, room.height);
      expect(faults(l, room.width)).toEqual([]);
      expect(l.height).toBe(room.height);
    }
    // On its side it is as tall as the map needs, and the camera takes it all in.
    expect(roomFor({ width: 800, height: 340 })).toEqual({ width: 800, height: 420 });
  });

  it("zooms in until many machines are boxes, and has the one searched for in the middle", () => {
    const phone = { width: 390, height: 720 };
    const room = roomFor(phone);
    for (const count of [CARDS_UP_TO + 1, 40, 200]) {
      const l = constellation(count, room.width, room.height);
      const home = homeFor(l, phone, false);
      expect(home.k).toBeLessThan(1);
      const zoom = zoomLimits(l, false, home.k);
      expect(boxed(l, zoom.max)).toBe(true);
      const middle = { x: phone.width / 2, y: phone.height / 2 };
      const outer = l.spots.reduce((a, b) => (b.x > a.x ? b : a));
      for (const k of [l.boxesAt * 1.05, l.boxesAt * 9]) {
        const c = cameraOn(outer, k, middle, zoom);
        expect(boxed(l, c.k)).toBe(true);
        expect(c.k).toBeLessThanOrEqual(zoom.max);
        expect(outer.x * c.k + c.x).toBeCloseTo(middle.x);
        expect(outer.y * c.k + c.y).toBeCloseTo(middle.y);
      }
    }
  });
});
