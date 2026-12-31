import { describe, expect, it } from "vitest";
import {
  addSpace,
  CARD_PARTS,
  type CardItem,
  type CardLayout,
  type CardPart,
  compactShrink,
  DEFAULT_CARD_LAYOUT,
  lineBoxes,
  linesOf,
  normalizeCardLayout,
  placeItem,
  placeOf,
  putBack,
  sameCardLayout,
  setWide,
  shownLines,
  stepItem,
  takeOff,
  targetOf,
} from "./cardLayout.logic";

const standard = DEFAULT_CARD_LAYOUT;
const all = (layout: CardLayout) => linesOf(layout).flatMap((l) => l.items);
const lines = (layout: CardLayout) => layout.middle.map((l) => l.join(" "));
const showing =
  (...parts: CardPart[]) =>
  (part: CardPart) =>
    parts.includes(part);
const drawn = (layout: CardLayout, ...parts: CardPart[]) =>
  shownLines(layout, showing(...parts)).map((l) => (l.blank ? "blank" : l.items.join(" ")));

describe("the standard card", () => {
  it("has every part once, and all of them on", () => {
    expect(
      all(standard)
        .filter((i) => !i.startsWith("space-"))
        .toSorted(),
    ).toEqual(Object.keys(CARD_PARTS).toSorted());
    expect(standard.hidden).toEqual([]);
  });

  it("is read back as it was saved", () => {
    expect(normalizeCardLayout(JSON.parse(JSON.stringify(standard)))).toEqual(standard);
  });
});

describe("placeItem", () => {
  it("moves a part along its line, to another line and to a line of its own", () => {
    const along = placeItem(standard, "due", { area: "top", line: 0, before: "ticket" });
    expect(along.top.slice(0, 3)).toEqual(["number", "due", "ticket"]);
    const across = placeItem(standard, "due", { area: "middle", line: 0, before: "labels" });
    expect(lines(across)).toEqual(["due labels", "machine", "progress"]);
    expect(across.top).not.toContain("due");
    const own = placeItem(standard, "due", { area: "middle", newLine: 1 });
    expect(lines(own)).toEqual(["labels", "due", "machine", "progress"]);
  });

  it("drops a line the part left empty, counting the target's lines without it", () => {
    const moved = placeItem(standard, "labels", { area: "middle", line: 0, before: null });
    expect(lines(moved)).toEqual(["machine labels", "progress"]);
  });

  it("shows a part that was off, and leaves the layout it was given alone", () => {
    const before = structuredClone(standard);
    const off = takeOff(standard, "sail");
    expect(placeItem(off, "sail", { area: "bottom", line: 0, before: null }).hidden).toEqual([]);
    expect(standard).toEqual(before);
  });

  it("keeps a space filling its line when it moves", () => {
    const moved = placeItem(standard, "space-2", { area: "middle", line: 0, before: "labels" });
    expect(moved.wide).toContain("space-2");
  });

  it("puts an item back where targetOf said it was", () => {
    const moved = all(standard).map((item) => ({ item, layout: placeItem(standard, item, targetOf(standard, item)!) }));
    expect(moved).toEqual(all(standard).map((item) => ({ item, layout: standard })));
    expect(targetOf(takeOff(standard, "due"), "due")).toBeNull();
  });
});

describe("taking off and putting back", () => {
  it("keeps a part's place, and its line's", () => {
    const off = takeOff(standard, "labels");
    expect(off.hidden).toEqual(["labels"]);
    expect(putBack(off, "labels")).toEqual(standard);
  });

  it("leaves a part that is always on", () => {
    expect(takeOff(standard, "attention")).toBe(standard);
  });

  it("removes a space outright", () => {
    const off = takeOff(standard, "space-1");
    expect(all(off)).not.toContain("space-1");
    expect(off.wide).toEqual(["space-2"]);
  });
});

describe("spaces", () => {
  it("adds small ones, each with an id of its own", () => {
    const one = addSpace(standard);
    const two = addSpace(one.layout, { area: "top", line: 0, before: "ticket" });
    expect([one.space, two.space]).toEqual(["space-3", "space-4"]);
    expect(lines(one.layout).at(-1)).toBe("space-3");
    expect(two.layout.wide).toEqual(standard.wide);
  });

  it("counts a card as the standard one when only the spaces' ids differ", () => {
    const off = takeOff(standard, "space-1");
    const { layout, space } = addSpace(off, { area: "top", line: 0, before: "time" });
    expect(sameCardLayout(layout, standard)).toBe(false);
    expect(sameCardLayout(setWide(layout, space, true), standard)).toBe(true);
  });
});

describe("stepItem", () => {
  const step = (from: CardLayout, item: CardItem, ...dirs: Array<Parameters<typeof stepItem>[2]>) =>
    dirs.reduce((layout, dir) => stepItem(layout, item, dir), from);

  it("goes along the line, past parts that are off, and stops at its ends", () => {
    const off = takeOff(standard, "ticket");
    expect(step(off, "project", "left").top.slice(0, 3)).toEqual(["project", "number", "ticket"]);
    expect(step(standard, "number", "left")).toBe(standard);
    expect(step(standard, "handoff", "right")).toBe(standard);
    expect(step(standard, "handoff", "left").bottom).toEqual(["prs", "thread", "space-2", "handoff", "automation"]);
  });

  it("goes to either side of the Merge and Fix that stay of pull requests that are off", () => {
    const off = takeOff(standard, "prs");
    expect(off.bottom).toEqual(["prs", "thread", "space-2", "automation", "handoff"]);
    const before = step(off, "thread", "left");
    expect(before.bottom).toEqual(["thread", "prs", "space-2", "automation", "handoff"]);
    expect(step(before, "thread", "left")).toBe(before);
    expect(step(before, "thread", "right").bottom).toEqual(off.bottom);
    // It isn't alone on their line, so it gets one of its own first.
    const joined = placeItem(takeOff(placeItem(standard, "prs", { area: "middle", newLine: 0 }), "prs"), "due", {
      area: "middle",
      line: 0,
      before: null,
    });
    expect(step(joined, "due", "down").middle.slice(0, 2)).toEqual([["prs"], ["due"]]);
  });

  it("goes down through every line and gap, and back up", () => {
    const seen: string[] = [];
    let layout = standard;
    for (let i = 0; i < 8; i++) {
      layout = stepItem(layout, "due", "down");
      const { area, line, items } = placeOf(layout, "due")!;
      seen.push(area === "middle" ? `${line}:${items.join(" ")}` : area);
    }
    expect(seen).toEqual([
      "0:due",
      "0:labels due",
      "1:due",
      "1:machine due",
      "2:due",
      "2:progress due",
      "3:due",
      "bottom",
    ]);
    expect(layout.bottom).toEqual(["prs", "thread", "due", "space-2", "automation", "handoff"]);
    for (let i = 0; i < 8; i++) layout = stepItem(layout, "due", "up");
    expect(sameCardLayout(layout, standard)).toBe(true);
  });

  it("goes past a line whose parts are all off, and doesn't join it", () => {
    const off = takeOff(standard, "machine");
    const down = step(off, "labels", "down");
    expect(down.middle).toEqual([["machine"], ["progress", "labels"]]);
    expect(step(off, "progress", "up").middle).toEqual([["labels", "progress"], ["machine"]]);
    // The pull requests' line is seen, as their Merge and Fix stay.
    const prs = placeItem(takeOff(standard, "prs"), "prs", { area: "middle", newLine: 1 });
    expect(step(takeOff(prs, "prs"), "labels", "down").middle[0]).toEqual(["prs", "labels"]);
  });
});

describe("shownLines", () => {
  it("leaves out what doesn't show, and lines with nothing on them", () => {
    expect(drawn(standard, "number", "time", "progress", "handoff")).toEqual([
      "number space-1 time",
      "progress",
      "space-2 handoff",
    ]);
  });

  it("leaves out parts that are off, but not the pull requests' Merge and Fix", () => {
    const off = takeOff(takeOff(standard, "time"), "prs");
    expect(drawn(off, "number", "time", "prs")).toEqual(["number", "prs"]);
  });

  it("drops a small space when the part before it doesn't show, or nothing follows it", () => {
    const { layout } = addSpace(standard, { area: "top", line: 0, before: "project" });
    expect(drawn(layout, "number", "ticket", "project")).toEqual(["number ticket space-3 project"]);
    expect(drawn(layout, "number", "project")).toEqual(["number project"]);
    expect(drawn(layout, "number", "ticket")).toEqual(["number ticket"]);
  });

  it("keeps room between lines only while there are lines on both sides", () => {
    const { layout } = addSpace(standard, { area: "middle", newLine: 1 });
    expect(drawn(layout, "number", "labels", "progress")).toEqual(["number", "labels", "blank", "progress"]);
    expect(drawn(layout, "number", "progress")).toEqual(["number", "progress"]);
    expect(drawn(layout, "number", "labels")).toEqual(["number", "labels"]);
  });

  it("keeps room under the title when nothing shows above it", () => {
    const { layout } = addSpace(standard, { area: "middle", newLine: 0 });
    expect(drawn(layout, "number", "progress")).toEqual(["number", "blank", "progress"]);
    expect(drawn(layout, "progress")).toEqual(["blank", "progress"]);
  });
});

describe("compactShrink", () => {
  it("leaves off the screenshots first and the lock last, and only then narrows the title", () => {
    const parts = ["title", "blocked", "project", "sailWord", "screenshots", "pr"] as const;
    expect(parts.toSorted((a, b) => compactShrink(b) - compactShrink(a))).toEqual([
      "screenshots",
      "sailWord",
      "project",
      "pr",
      "blocked",
      "title",
    ]);
    // Under 1, a browser takes only that share of what is too much.
    expect(compactShrink("title")).toBe(1);
  });
});

describe("lineBoxes", () => {
  /** What goes first to what goes last, once every text is at its narrowest. */
  const goes = (layout: CardLayout, ...items: CardItem[]) =>
    lineBoxes(layout, items)
      .filter((b) => b.shrink > 0)
      .toSorted((a, b) => b.shrink - a.shrink)
      .map((b) => b.items[0]);

  it("gives up chips from the last run to the first, the right edge after them, and then a text", () => {
    const layout = placeItem(standard, "progress", { area: "top", line: 0, before: "blocked" });
    const items: CardItem[] = ["number", "ticket", "review", "blocked", "progress", "due", "space-1", "time", "star"];
    const boxes = lineBoxes(layout, items);
    expect(boxes.map((b) => [b.kind, b.items.join(" ")])).toEqual([
      ["keep", "number"],
      ["chip", "ticket review"],
      ["keep", "blocked"],
      ["text", "progress"],
      ["chip", "due"],
      ["fill", "space-1"],
      ["chip", "time star"],
    ]);
    expect(goes(layout, ...items)).toEqual(["due", "ticket", "time", "progress"]);
    // Each gives up all its room before the next loses any.
    const shrinks = boxes.map((b) => b.shrink).filter((n) => n > 0);
    for (const [i, n] of shrinks.toSorted((a, b) => a - b).entries()) expect(n).toBe(1e5 ** i);
  });

  it("gives up optional texts before the words of one that is always on, and the pull requests last", () => {
    for (const items of [
      ["prs", "import", "number", "progress", "blocked", "time"],
      ["time", "progress", "blocked", "import", "number", "prs"],
    ] as CardItem[][]) {
      expect(goes(standard, ...items)).toEqual(["time", "progress", "import", "prs"]);
    }
  });

  it("never takes room from the number and the marks", () => {
    const marks: CardItem[] = ["number", "blocked", "attention"];
    expect(lineBoxes(standard, [...marks, "progress", "prs"]).filter((b) => b.shrink === 0)).toMatchObject(
      marks.map((item) => ({ kind: "keep", items: [item], grow: 0 })),
    );
  });

  it("never leaves off a kept chip, wherever a crowded line has it", () => {
    const layout = placeItem(standard, "thread", { area: "top", line: 0, before: null });
    const crowded: CardItem[] = ["number", "ticket", "review", "sail", "due", "space-1", "time", "star", "thread"];
    expect(goes(layout, ...crowded)).toEqual(["ticket", "time"]);
    expect(lineBoxes(layout, crowded).at(-1)!.items).toEqual(["time", "star", "thread"]);
    const boxes = lineBoxes(layout, crowded, ["thread"]);
    expect(boxes.at(-1)).toEqual({ kind: "chip", items: ["thread"], grow: 0, shrink: 0 });
    expect(boxes.at(-2)!.items).toEqual(["time", "star"]);
    // Between other chips, neither side takes it into its run.
    expect(lineBoxes(layout, ["ticket", "thread", "due"], ["thread"]).map((b) => [b.items[0], b.shrink > 0])).toEqual([
      ["ticket", true],
      ["thread", false],
      ["due", true],
    ]);
  });

  it("gives the labels their room before the current step beside them, and a filling space what is left", () => {
    const [labels, progress, fill, chips] = lineBoxes(standard, ["labels", "progress", "space-1", "time"]);
    expect(labels!.grow / progress!.grow).toBeGreaterThanOrEqual(1e5);
    expect(progress!.grow / fill!.grow).toBeGreaterThanOrEqual(1e5);
    expect(chips!.grow).toBe(0);
  });

  it("keeps a small space with the chips beside it", () => {
    const { layout } = addSpace(standard, { area: "top", line: 0, before: "manual" });
    expect(lineBoxes(layout, ["ticket", "space-3", "manual"])).toHaveLength(1);
  });

  it("stays within what a browser can add up", () => {
    const items = Array.from({ length: 9 }, (_, i): CardItem[] => [i % 2 ? "ticket" : "due", "number"]).flat();
    const sum = lineBoxes(standard, ["progress", "labels", "machine", "prs", ...items]).reduce(
      (total, b) => total + b.shrink * 1000,
      0,
    );
    // The largest 32-bit float, which is what flex-shrink is kept in.
    expect(sum).toBeLessThan(3.4e38);
  });
});

describe("normalizeCardLayout", () => {
  it("falls back to the standard card for anything that isn't a layout", () => {
    for (const bad of [null, undefined, 3, "top", [], {}, { top: "number" }]) {
      expect(normalizeCardLayout(bad)).toBe(standard);
    }
  });

  it("drops unknown and repeated ids, empty lines, and hiding what is always on", () => {
    const layout = normalizeCardLayout({
      ...standard,
      top: ["number", "number", "nonsense", 4, "space-0", "space-x", ...standard.top.slice(1)],
      middle: [[], ["labels", "ticket"], "machine", ["machine"], ["progress"]],
      hidden: ["number", "sail", "sail", "nonsense"],
      wide: ["space-1", "space-9", "space-2"],
    });
    expect(layout).toEqual({ ...standard, hidden: ["sail"] });
  });

  /** As an older version saved it. */
  const without = (part: CardPart, from = standard) => ({
    ...from,
    top: from.top.filter((i) => i !== part),
    middle: from.middle.map((l) => l.filter((i) => i !== part)),
    bottom: from.bottom.filter((i) => i !== part),
  });

  it("puts a part it doesn't have beside the one it follows on the standard card", () => {
    const parts = Object.keys(CARD_PARTS) as CardPart[];
    const areas = (layoutOf: (part: CardPart) => CardLayout) =>
      parts.map((part) => [part, placeOf(layoutOf(part), part)?.area]);
    expect(areas((part) => normalizeCardLayout(without(part)))).toEqual(areas(() => standard));
    expect(normalizeCardLayout(without("machine")).middle).toEqual(standard.middle);
    const moved = placeItem(standard, "due", { area: "bottom", line: 0, before: "prs" });
    expect(normalizeCardLayout(without("thread", moved)).bottom).toEqual(moved.bottom);
  });

  it("puts a missing part at the right edge beside what follows it, not before the space", () => {
    expect(normalizeCardLayout(without("automation")).bottom).toEqual(standard.bottom);
    const moved = placeItem(standard, "handoff", { area: "middle", newLine: 0 });
    expect(normalizeCardLayout(without("automation", moved)).middle[0]).toEqual(["automation", "handoff"]);
    // Taken off, the hand-off button still keeps its place.
    expect(normalizeCardLayout(without("automation", takeOff(standard, "handoff"))).bottom).toEqual(standard.bottom);
  });

  it("has every part once, whatever is saved", () => {
    const layout = normalizeCardLayout({ top: ["due"], middle: [["handoff", "space-4"]], bottom: [] });
    const parts = all(layout).filter((i) => i !== "space-4");
    expect(parts.toSorted()).toEqual(Object.keys(CARD_PARTS).toSorted());
  });
});
