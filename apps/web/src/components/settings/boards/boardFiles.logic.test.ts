import { MOVE_PART_BYTES, type OldBoardsView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fileProblem, leftOutLine, oldBoardsRow, partRange, sizeLine } from "./boardFiles.logic";

describe("partRange", () => {
  it("cuts a file into move parts, the last one short", () => {
    const size = MOVE_PART_BYTES * 2 + 10;
    expect(partRange(0, size)).toEqual({ start: 0, end: MOVE_PART_BYTES });
    expect(partRange(2, size)).toEqual({ start: MOVE_PART_BYTES * 2, end: size });
  });
});

describe("fileProblem", () => {
  it("takes a board file and refuses anything else, or an empty one", () => {
    expect(fileProblem({ name: "x-boards-2026-12-16.boards", size: 100 })).toBeNull();
    expect(fileProblem({ name: "BACKUP.BOARDS", size: 100 })).toBeNull();
    expect(fileProblem({ name: "dump.json", size: 100 })).toMatch(/isn't a board file/);
    expect(fileProblem({ name: "a.boards", size: 0 })).toMatch(/empty/);
  });
});

describe("sizeLine", () => {
  it("reads as people do", () => {
    expect(sizeLine(512)).toBe("512 B");
    expect(sizeLine(1536)).toBe("1.5 KB");
    expect(sizeLine(300 * 1024 * 1024)).toBe("300 MB");
  });
});

describe("oldBoardsRow", () => {
  const found = (brought: boolean) =>
    ({
      found: true,
      report: {},
      brought: brought ? { at: "2026-12-19T00:00:00.000Z" } : null,
      removed: false,
      warnings: [],
    }) as unknown as OldBoardsView;
  const read = (data: OldBoardsView | undefined, error: Error | null = null) => ({ data, error });

  it("holds the place a link to Bring them in lands on from the first frame, so a late scan still ends there", () => {
    // A first-run link opens the page while the scan runs: the anchor is there before the report, and stays the
    // same row once it comes, however late.
    const states = [read(undefined), read(undefined), read(found(false))].map(oldBoardsRow);
    expect(states).toEqual(["reading", "reading", "bring"]);
  });

  it("keeps the place when the scan fails, with what went wrong", () => {
    expect(oldBoardsRow(read(undefined, new Error("offline")))).toBe("failed");
    // Read once, a failed refresh doesn't take the confirmation away.
    expect(oldBoardsRow(read(found(false), new Error("offline")))).toBe("bring");
  });

  it("shows nothing without an old folder, and what came once its boards are brought", () => {
    expect(oldBoardsRow(read({ found: false, dataDir: null }))).toBeNull();
    expect(oldBoardsRow(read(found(true)))).toBe("brought");
  });
});

describe("leftOutLine", () => {
  it("names the boards an export of every board leaves out", () => {
    expect(leftOutLine([{ name: "Main", error: null }])).toBeNull();
    expect(
      leftOutLine([
        { name: "Main", error: null },
        { name: "Side", error: "unreadable" },
      ]),
    ).toBe("Left out, as they can't be read: Side.");
  });
});
