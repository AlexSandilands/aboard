import { describe, expect, it } from "vitest";
import {
  DEFAULT_SIDEBAR_SIZING as FULL,
  readSidebarSizing,
  sizeAtWidth,
  toggleHidden,
  toggleSize,
  withSize,
} from "./sidebarState";

const RAIL = withSize(FULL, "rail");

describe("toggleSize", () => {
  it("goes between full and the rail", () => {
    expect(toggleSize(FULL, true)).toEqual({ size: "rail", shown: "rail" });
    expect(toggleSize(RAIL, true)).toEqual(FULL);
  });

  it("hides a sidebar that has no rail", () => {
    expect(toggleSize(FULL, false).size).toBe("hidden");
  });

  it("brings a hidden sidebar back as it was", () => {
    expect(toggleSize(withSize(RAIL, "hidden"), true)).toEqual(RAIL);
    expect(toggleSize(withSize(FULL, "hidden"), true)).toEqual(FULL);
  });
});

describe("toggleHidden", () => {
  it("hides either size and brings the same one back", () => {
    for (const sizing of [FULL, RAIL]) {
      expect(toggleHidden(sizing).size).toBe("hidden");
      expect(toggleHidden(toggleHidden(sizing))).toEqual(sizing);
    }
  });
});

describe("sizeAtWidth", () => {
  it("snaps to the rail halfway below the least width, and hides at the edge", () => {
    expect([208, 128, 127, 48, 24, 23, -40].map((width) => sizeAtWidth(width, 208, 48))).toEqual([
      "full",
      "full",
      "rail",
      "rail",
      "rail",
      "hidden",
      "hidden",
    ]);
  });
});

describe("readSidebarSizing", () => {
  it("keeps what was saved", () => {
    expect(readSidebarSizing({ size: "hidden", shown: "rail" })).toEqual({ size: "hidden", shown: "rail" });
    expect(readSidebarSizing({ size: "rail", shown: "full" })).toEqual(RAIL);
  });

  it("falls back to full for anything else", () => {
    for (const saved of [undefined, null, {}, "rail", { size: "tiny" }]) expect(readSidebarSizing(saved)).toEqual(FULL);
  });
});
