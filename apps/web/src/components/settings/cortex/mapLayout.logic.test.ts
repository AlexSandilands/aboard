import { describe, expect, it } from "vitest";
import { CARDS_UP_TO } from "./machines.logic";
import { constellation, curveTo, fan, type MapLayout, narrowed, type Spot } from "./mapLayout.logic";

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

  it("keeps 400 lights far enough apart to be told apart", () => {
    const { spots } = constellation(400, 846);
    const nearest = Math.min(
      ...spots.map((a, i) => Math.min(...spots.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y)), Infinity)),
    );
    expect(nearest).toBeGreaterThan(5);
  });
});
