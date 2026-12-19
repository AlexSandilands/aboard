import { MOVE_PART_BYTES } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fileProblem, leftOutLine, partRange, sizeLine } from "./boardFiles.logic";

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
