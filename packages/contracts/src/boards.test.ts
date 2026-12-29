import { describe, expect, it } from "vitest";
import { boardAddressNames, boardAtAddress, splitBoardPath, splitPagePath } from "./boards.ts";

/** The address names of boards with these names, oldest first. Their ids are `board001`, `board002`, … */
const named = (...names: string[]): string[] => [
  ...boardAddressNames(names.map((name, i) => ({ id: `board00${i + 1}`, name }))).values(),
];

describe("a board's name in its address", () => {
  it.each([
    ["Main", "main"],
    ["My Work!", "my-work"],
    ["  --Side // projects-- ", "side-projects"],
    ["Café Zoë", "cafe-zoe"],
    ["Straße Øst Łódź", "strasse-ost-lodz"],
    ["R&D 2026", "r-d-2026"],
    ["🚀 Launch 🚀", "launch"],
    ["api", "api"],
  ])("%j is %s", (name, address) => {
    expect(named(name)).toEqual([address]);
  });

  it("is the id when nothing is left of the name", () => {
    expect(named("🚀", "仕事", "!!!")).toEqual(["board001", "board002", "board003"]);
  });

  it("keeps a name of the longest there is whole", () => {
    const longest = "a very long name ".repeat(4).slice(0, 60);
    expect(named(longest)[0]).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(named(longest)[0]!.length).toBeGreaterThan(50);
  });

  it("goes to the older of two that come to the same", () => {
    expect(named("Work", "Work!", "¡Work!")).toEqual(["work", "work-2", "work-3"]);
  });

  it("is not taken from an older board by a new one, a numbered one included", () => {
    expect(named("Work", "Work!", "Work 2")).toEqual(["work", "work-2", "work-2-2"]);
    expect(named("Work 2", "Work-2", "Work", "Work!")).toEqual(["work-2", "work-2-2", "work", "work-3"]);
  });

  it("is never another board's id", () => {
    const boards = [
      { id: "aaaaaaaa", name: "Personal" },
      { id: "personal", name: "🏠" },
      { id: "projects", name: "Projects" },
    ];
    expect([...boardAddressNames(boards)]).toEqual([
      ["aaaaaaaa", "personal-2"],
      ["personal", "personal"],
      ["projects", "projects"],
    ]);
    // Nor that of one that is gone, whose links would open this board; the other has an address no more.
    expect([...boardAddressNames(boards.slice(0, 1), ["personal"])]).toEqual([["aaaaaaaa", "personal-2"]]);
  });
});

describe("the address of a page", () => {
  it("names its board by name or by id, where a program's has the id alone", () => {
    expect(splitPagePath("/b/my-work/settings")).toEqual({ board: "my-work", path: "/settings" });
    expect(splitPagePath("/b/k3f9x2ab/")).toEqual({ board: "k3f9x2ab", path: "/" });
    expect(splitPagePath("/b/main")).toEqual({ board: "main", path: "/" });
    expect(splitPagePath("/settings/boards")).toEqual({ board: null, path: "/settings/boards" });
    expect(splitBoardPath("/b/my-work/api/tasks")).toEqual({ board: null, path: "/b/my-work/api/tasks" });
  });

  it("is looked up by id first, then by name", () => {
    const boards = [
      { id: "aaaaaaaa", path: "/" },
      { id: "bbbbbbbb", path: "/b/personal/" },
      { id: "cccccccc", path: "/b/bbbbbbbb-2/" },
    ];
    expect(boardAtAddress(boards, "personal")?.id).toBe("bbbbbbbb");
    expect(boardAtAddress(boards, "bbbbbbbb")?.id).toBe("bbbbbbbb");
    expect(boardAtAddress(boards, "aaaaaaaa")?.id).toBe("aaaaaaaa");
    expect(boardAtAddress(boards, "main")).toBeNull();
  });
});
