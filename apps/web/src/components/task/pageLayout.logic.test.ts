import { describe, expect, it } from "vitest";

import {
  DEFAULT_LAYOUT,
  isFolded,
  moveBlock,
  moveBlockToColumn,
  moveRow,
  moveRowToGroup,
  normalizeSectionLayout,
  type SectionLayout,
  shownBlocks,
} from "./pageLayout.logic";
import { SECTION_IDS } from "./sections.logic";

const layout = (patch: Partial<SectionLayout> = {}): SectionLayout => ({ ...DEFAULT_LAYOUT, ...patch });
const inColumn = ({ blocks, columns }: Pick<SectionLayout, "blocks" | "columns">, column: "main" | "rail") =>
  blocks.filter((id) => columns[id] === column);

describe("DEFAULT_LAYOUT", () => {
  it("has every section once, in the order the ids are listed", () => {
    const shown = shownBlocks(layout(), []).flatMap((block) => block.sections);
    expect(shown).toEqual([...SECTION_IDS]);
  });
});

describe("normalizeSectionLayout", () => {
  it("is the default when nothing is saved, or the save is damaged", () => {
    for (const saved of [{}, null, undefined, "plan", 3, [], { blocks: "plan", rows: 5, columns: null, hidden: {} }]) {
      expect(normalizeSectionLayout(saved)).toEqual(DEFAULT_LAYOUT);
    }
    expect(normalizeSectionLayout({ rows: { work: "links", settings: null } })).toEqual(DEFAULT_LAYOUT);
  });

  it("starts from the default for a layout of the old panel", () => {
    const old = { order: ["logbook", "labels"], columns: { usage: "main" }, collapsed: { labels: true } };
    expect(normalizeSectionLayout(old)).toEqual(DEFAULT_LAYOUT);
  });

  it("drops unknown ids, values and duplicates", () => {
    const read = normalizeSectionLayout({
      blocks: ["plan", "nope", "plan", 3, "links"],
      columns: { plan: "rail", work: "side", nope: "main" },
      hidden: ["usage", "work", "nope", "usage"],
      collapsed: { links: false, plan: "yes", nope: true, work: true },
    });
    expect(read.blocks.toSorted()).toEqual(DEFAULT_LAYOUT.blocks.toSorted());
    expect(read.columns).toEqual({ ...DEFAULT_LAYOUT.columns, plan: "rail" });
    expect(read.hidden).toEqual(["usage", "work"]);
    expect(read.collapsed).toEqual({ links: false });
  });

  it("keeps a row in the first group that names it, and only rows in groups", () => {
    const { rows } = normalizeSectionLayout({
      rows: { work: ["links", "plan", "logbook"], settings: ["links", "sail"], history: ["logbook", "usage"] },
    });
    expect(rows.work.filter((id) => id === "links" || id === "logbook")).toEqual(["links", "logbook"]);
    expect(rows.settings).not.toContain("links");
    expect(rows.history).toEqual(["usage"]);
    expect(Object.values(rows).flat().toSorted()).toEqual(Object.values(DEFAULT_LAYOUT.rows).flat().toSorted());
  });

  it("puts what a save lacks after what it follows by default", () => {
    const read = normalizeSectionLayout({
      blocks: ["history", "plan", "description", "settings"],
      rows: { ...DEFAULT_LAYOUT.rows, work: ["relations", "review", "links", "sessions"] },
    });
    expect(read.blocks).toEqual(["history", "plan", "description", "work", "settings"]);
    expect(read.rows.work).toEqual(["relations", "review", "screenshots", "links", "sessions"]);
  });

  it("keeps a layout it wrote as it is", () => {
    const saved = layout({
      ...moveBlockToColumn(layout(), "plan", "rail"),
      ...moveRowToGroup(layout(), "links", "history"),
      hidden: ["settings", "review"],
      collapsed: { plan: true },
    });
    expect(normalizeSectionLayout(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });
});

describe("isFolded", () => {
  it("has the cards open and the rows folded, unless the user chose", () => {
    expect(isFolded({ collapsed: {} }, "plan")).toBe(false);
    expect(isFolded({ collapsed: {} }, "review")).toBe(true);
    expect(isFolded({ collapsed: { plan: true, review: false } }, "plan")).toBe(true);
    expect(isFolded({ collapsed: { plan: true, review: false } }, "review")).toBe(false);
  });
});

describe("moving blocks", () => {
  it("takes the place of the one it is dropped on, in either direction", () => {
    expect(moveBlock(layout(), "history", "plan").blocks).toEqual([
      "description",
      "history",
      "plan",
      "work",
      "settings",
    ]);
    expect(moveBlock(layout(), "description", "work").blocks).toEqual([
      "plan",
      "work",
      "description",
      "settings",
      "history",
    ]);
    expect(moveBlock(layout(), "plan", "plan").blocks).toEqual(DEFAULT_LAYOUT.blocks);
  });

  it("goes to the other column at a block's place, or last", () => {
    const at = moveBlockToColumn(layout(), "plan", "rail", "settings");
    expect(inColumn(at, "rail")).toEqual(["work", "plan", "settings", "history"]);
    expect(inColumn(at, "main")).toEqual(["description"]);
    const last = moveBlockToColumn(layout(), "work", "main");
    expect(inColumn(last, "main")).toEqual(["description", "plan", "work"]);
  });

  it("can empty a column and fill it again", () => {
    const one = layout(moveBlockToColumn(layout(), "description", "rail"));
    const moved = layout(moveBlockToColumn(one, "plan", "rail"));
    expect(inColumn(moved, "main")).toEqual([]);
    const back = moveBlockToColumn(moved, "plan", "main");
    expect(inColumn(back, "main")).toEqual(["plan"]);
    expect(back.blocks).toHaveLength(DEFAULT_LAYOUT.blocks.length);
  });
});

describe("moving rows", () => {
  it("moves within a group, and to another at the row it is dropped on", () => {
    expect(moveRow(layout(), "relations", "review").rows.work).toEqual([
      "relations",
      "review",
      "screenshots",
      "sessions",
      "links",
    ]);
    const { rows } = moveRow(layout(), "usage", "links");
    expect(rows.work).toEqual(["review", "screenshots", "sessions", "usage", "links", "relations"]);
    expect(rows.history).toEqual(["logbook"]);
  });

  it("goes last in a group, an emptied one too", () => {
    const { rows } = moveRowToGroup(layout(), "usage", "settings");
    expect(rows.settings).toEqual(["properties", "sail", "usage"]);
    const emptied = moveRowToGroup(layout({ rows }), "logbook", "work").rows;
    expect(emptied.history).toEqual([]);
    expect(moveRowToGroup(layout({ rows: emptied }), "sail", "history").rows.history).toEqual(["sail"]);
  });

  it("stays emptied when it is read back", () => {
    const { rows } = moveRowToGroup(
      layout({ rows: moveRowToGroup(layout(), "usage", "work").rows }),
      "logbook",
      "work",
    );
    expect(normalizeSectionLayout({ rows }).rows).toEqual(rows);
  });
});

describe("shownBlocks", () => {
  it("leaves out what is hidden and what doesn't apply to the task", () => {
    const shown = shownBlocks(layout({ hidden: ["usage", "settings"] }), ["plan", "screenshots"]);
    expect(shown.map((block) => [block.id, block.sections])).toEqual([
      ["description", ["description"]],
      ["work", ["review", "sessions", "links", "relations"]],
      ["history", ["logbook"]],
    ]);
  });

  it("leaves out a group with nothing left in it", () => {
    const shown = shownBlocks(layout({ hidden: ["properties"] }), ["sail"]);
    expect(shown.map((block) => block.id)).not.toContain("settings");
  });
});
