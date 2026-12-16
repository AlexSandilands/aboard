import { MOVE_PART_BYTES } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fileProblem, leftToDo, partRange, sizeLine, typedPathMatches } from "./boardFiles.logic";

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

describe("typedPathMatches", () => {
  it("needs the folder's path, with or without a slash at the end", () => {
    expect(typedPathMatches("/home/me/.board/", "/home/me/.board")).toBe(true);
    expect(typedPathMatches(" /home/me/.board ", "/home/me/.board")).toBe(true);
    expect(typedPathMatches("/home/me", "/home/me/.board")).toBe(false);
    expect(typedPathMatches("", "/")).toBe(false);
  });
});

describe("sizeLine", () => {
  it("reads as people do", () => {
    expect(sizeLine(512)).toBe("512 B");
    expect(sizeLine(1536)).toBe("1.5 KB");
    expect(sizeLine(300 * 1024 * 1024)).toBe("300 MB");
  });
});

describe("leftToDo", () => {
  it("counts folders, machines and worktrees", () => {
    const board = { id: "b", name: "B", path: "/b/b", archived: false, projects: [], held: [] };
    const counts = { tasks: 0, projects: 0, images: 0, machineNumbered: 0, sailRuns: 0, notifications: 0 };
    expect(
      leftToDo({
        boards: [{ ...board, counts, folders: ["a", "b"] }],
        machines: [{ name: "m", command: "c" }],
        worktrees: [],
        at: "",
      }),
    ).toBe(3);
  });
});
