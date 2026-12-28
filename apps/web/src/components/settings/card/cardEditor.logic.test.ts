import { describe, expect, it } from "vitest";
import { DEFAULT_CARD_LAYOUT, placeItem, takeOff } from "~/components/board/cardLayout.logic";
import { inBox, itemAfter, nearestPlace, placesWithout, placeWords, sameSpot, type Place } from "./cardEditor.logic";

/** The standard card's lines, 20 high, with a gap of 10 around each one under the title. */
const drawn: Place[] = [
  { top: 0, bottom: 20, area: "top", line: 0 },
  { top: 60, bottom: 70, newLine: 0 },
  { top: 70, bottom: 90, area: "middle", line: 0 },
  { top: 90, bottom: 100, newLine: 1 },
  { top: 100, bottom: 120, area: "middle", line: 1 },
  { top: 120, bottom: 130, newLine: 2 },
  { top: 130, bottom: 150, area: "middle", line: 2 },
  { top: 150, bottom: 160, newLine: 3 },
  { top: 160, bottom: 180, area: "bottom", line: 0 },
];
const at = (y: number, item: Parameters<typeof placesWithout>[2]) => {
  const place = nearestPlace(placesWithout(drawn, DEFAULT_CARD_LAYOUT, item), y)!;
  return "newLine" in place ? `new ${place.newLine}` : `${place.area} ${place.line}`;
};

describe("where a part lands", () => {
  it("is the line under the pointer, or a new line in the gap between two", () => {
    expect([10, 80, 95, 110, 140, 170].map((y) => at(y, "due"))).toEqual([
      "top 0",
      "middle 0",
      "new 1",
      "middle 1",
      "middle 2",
      "bottom 0",
    ]);
  });

  it("is the nearest one over the title and past the card's edges", () => {
    expect([-30, 25, 50, 400].map((y) => at(y, "due"))).toEqual(["top 0", "top 0", "new 0", "bottom 0"]);
  });

  it("reaches a little into the lines beside a gap", () => {
    expect([87, 103, 85].map((y) => at(y, "due"))).toEqual(["new 1", "new 1", "middle 0"]);
  });

  it("counts the lines without the part's own", () => {
    // The machine line is the part's own: its place is the gap it leaves, and the progress line moves up to it.
    expect([80, 95, 110, 125, 140, 155].map((y) => at(y, "machine"))).toEqual([
      "middle 0",
      "new 1",
      "new 1",
      "new 1",
      "middle 1",
      "new 2",
    ]);
  });

  it("leaves out lines that aren't drawn", () => {
    const places = placesWithout([{ top: 5, bottom: 5, area: "middle", line: 0 }], DEFAULT_CARD_LAYOUT, "due");
    expect(places).toEqual([]);
    expect(nearestPlace(places, 5)).toBeUndefined();
  });
});

describe("itemAfter", () => {
  const box = (left: number, top: number) => ({ left, top, right: left + 40, bottom: top + 20 });
  const items = [
    { id: "number" as const, box: box(0, 0) },
    { id: "ticket" as const, box: box(50, 0) },
    { id: "due" as const, box: box(0, 24) },
  ];

  it("goes by the middle of each part, on the pointer's row when the line wraps", () => {
    expect(itemAfter(items, 10, 10)).toBe("number");
    expect(itemAfter(items, 30, 10)).toBe("ticket");
    expect(itemAfter(items, 95, 10)).toBe("due");
    expect(itemAfter(items, 10, 34)).toBe("due");
    expect(itemAfter(items, 30, 34)).toBeNull();
  });

  it("puts a part on either side of the Merge and Fix that stay", () => {
    const off = takeOff(DEFAULT_CARD_LAYOUT, "prs");
    const drop = (x: number) =>
      placeItem(off, "due", { area: "bottom", line: 0, before: itemAfter([{ id: "prs", box: box(0, 0) }], x, 10) });
    expect(drop(10).bottom).toEqual(["due", "prs", "thread", "space-2", "automation", "handoff"]);
    expect(drop(30).bottom).toEqual(["prs", "thread", "space-2", "automation", "handoff", "due"]);
  });
});

describe("placeWords", () => {
  it("counts what is seen on the line, the Merge and Fix that stay too", () => {
    const layout = takeOff(takeOff(DEFAULT_CARD_LAYOUT, "prs"), "ticket");
    expect(placeWords(layout, "thread")).toBe("2 of 5 on the last line");
    expect(placeWords(layout, "project")).toBe("2 of 17 on the line above the title");
    expect(placeWords(takeOff(layout, "labels"), "progress")).toBe("1 of 1 on line 2 under the title");
  });
});

it("compares spots and boxes", () => {
  expect(sameSpot({ area: "top", line: 0, before: "due" }, { area: "top", line: 0, before: "due" })).toBe(true);
  expect(sameSpot({ area: "middle", newLine: 0 }, "off")).toBe(false);
  expect(inBox({ left: 0, top: 0, right: 10, bottom: 10 }, 12, 5)).toBe(false);
  expect(inBox({ left: 0, top: 0, right: 10, bottom: 10 }, 12, 5, 4)).toBe(true);
});
