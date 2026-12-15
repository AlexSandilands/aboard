import { describe, expect, it } from "vitest";
import {
  canStart,
  cortexAddress,
  moveActions,
  moveFraction,
  oldCopyLine,
  oldResult,
  previewCounts,
  stageLine,
} from "./moveBoard.logic";

describe("cortexAddress", () => {
  it("keeps the origin of an address", () => {
    expect(cortexAddress(" https://cortex.example.com/b/abc/ ")).toEqual({ url: "https://cortex.example.com" });
    expect(cortexAddress("http://127.0.0.1:4318")).toEqual({ url: "http://127.0.0.1:4318" });
  });

  it("takes an address typed without its scheme as https", () => {
    expect(cortexAddress("cortex.example.com")).toEqual({ url: "https://cortex.example.com" });
  });

  it("says what is wrong with anything else", () => {
    expect(cortexAddress("  ")).toEqual({ problem: "Enter your Cortex's address." });
    expect(cortexAddress("ftp://cortex.example.com")).toEqual({ problem: "Use an https:// address." });
    expect(cortexAddress("https://")).toEqual({ problem: "That isn't an address." });
  });
});

describe("previewCounts", () => {
  it("counts tasks and projects, and images when there are any", () => {
    expect(previewCounts({ counts: { tasks: 12, projects: 3, images: 4 } })).toBe("12 tasks in 3 projects, 4 images");
    expect(previewCounts({ counts: { tasks: 1, projects: 1, images: 0 } })).toBe("1 task in 1 project");
  });
});

describe("stageLine", () => {
  const move = { direction: "to-cortex" as const, progress: null, error: null };

  it("counts the parts while copying", () => {
    expect(stageLine({ ...move, stage: "copying", progress: { done: 2, total: 5 } })).toBe("Copying, 2 of 5 parts");
    expect(stageLine({ ...move, stage: "copying" })).toBe("Copying");
  });

  it("says where a move stands", () => {
    expect(stageLine({ ...move, stage: "allowing" })).toBe("Waiting for you to allow it on Cortex");
    expect(stageLine({ ...move, stage: "archiving" })).toBe("Archiving the board that leaves");
    expect(stageLine({ ...move, stage: "done" })).toBe("Moved");
  });
});

describe("moveFraction", () => {
  it("is what was copied, full once done, and nothing to show before", () => {
    expect(moveFraction({ stage: "copying", progress: { done: 1, total: 4 } })).toBe(0.25);
    expect(moveFraction({ stage: "done", progress: null })).toBe(1);
    expect(moveFraction({ stage: "checking", progress: null })).toBeNull();
    expect(moveFraction({ stage: "copying", progress: { done: 0, total: 0 } })).toBeNull();
  });
});

describe("moveActions", () => {
  it("cancels a move until the new board is being put on the list", () => {
    expect(moveActions({ stage: "copying" })).toEqual({ retry: false, cancel: true, dismiss: false });
    expect(moveActions({ stage: "committing" }).cancel).toBe(false);
    expect(moveActions({ stage: "finishing" }).cancel).toBe(false);
  });

  it("tries one again that is waiting for Cortex", () => {
    expect(moveActions({ stage: "waiting" })).toEqual({ retry: true, cancel: true, dismiss: false });
  });

  it("only dismisses one that is over", () => {
    for (const stage of ["done", "failed", "cancelled"] as const) {
      expect(moveActions({ stage })).toEqual({ retry: false, cancel: false, dismiss: true });
    }
  });
});

describe("what becomes of the old copy", () => {
  it("says so before the move, for either way", () => {
    expect(oldCopyLine("to-cortex", false)).toMatch(/^The board here stays, archived/);
    expect(oldCopyLine("from-cortex", true)).toMatch(/^The board on Cortex is deleted once the new one is checked/);
  });

  it("says so after it, with why it wasn't deleted", () => {
    expect(oldResult({ direction: "to-cortex", old: "deleted", oldNote: null })).toBe("The board here was deleted.");
    expect(oldResult({ direction: "from-cortex", old: "archived", oldNote: "Its backup failed" })).toBe(
      "The board on Cortex is still archived: Its backup failed",
    );
    expect(oldResult({ direction: "to-cortex", old: null, oldNote: null })).toBeNull();
  });
});

describe("canStart", () => {
  const preview = { refusals: [] };
  const url = { url: "https://cortex.example.com" };

  it("needs the board read, an address, nothing in the way and the deletion confirmed", () => {
    expect(canStart(preview, url, true)).toBe(true);
    expect(canStart(undefined, url, true)).toBe(false);
    expect(canStart(preview, { problem: "no" }, true)).toBe(false);
    expect(canStart(preview, url, false)).toBe(false);
    expect(canStart({ refusals: [{ kind: "running", message: "", items: [] }] }, url, true)).toBe(false);
  });
});
