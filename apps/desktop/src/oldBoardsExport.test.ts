import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportReplacing } from "./oldBoardsExport.ts";

describe("exporting the old boards to a file", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "old-boards-export-"));
    file = join(dir, "boards.boards");
    writeFileSync(file, "the export from before");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("replaces the file chosen only once the new one is whole, and names it", async () => {
    const done = await exportReplacing(file, async (path) => {
      expect(readFileSync(file, "utf8")).toBe("the export from before");
      writeFileSync(path, "new");
      return { code: 0, output: `Wrote 2 board(s) to ${path}.` };
    });
    expect(done).toEqual({ ok: true, lines: `Wrote 2 board(s) to ${file}.` });
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["boards.boards"]);
  });

  it("keeps the file there was when the export fails or can't start, and says why", async () => {
    const failed = await exportReplacing(file, async (path) => {
      writeFileSync(path, "half");
      return { code: 1, output: "The old board server is running" };
    });
    expect(failed).toEqual({ ok: false, lines: "The old board server is running" });
    const thrown = await exportReplacing(file, () => Promise.reject(new Error("spawn ENOENT")));
    expect(thrown).toEqual({ ok: false, lines: "spawn ENOENT" });
    expect(readFileSync(file, "utf8")).toBe("the export from before");
    expect(readdirSync(dir)).toEqual(["boards.boards"]);
  });

  it("touches no other file beside it, whatever its name", async () => {
    const sibling = join(dir, ".boards.boards.exporting");
    writeFileSync(sibling, "someone else's");
    const failed = await exportReplacing(file, async () => ({ code: 1, output: "fail" }));
    expect(failed.ok).toBe(false);
    expect(readFileSync(sibling, "utf8")).toBe("someone else's");
    const done = await exportReplacing(file, async (path) => {
      writeFileSync(path, "new");
      return { code: 0, output: "" };
    });
    expect(done.ok).toBe(true);
    expect(readFileSync(sibling, "utf8")).toBe("someone else's");
    expect(readdirSync(dir).toSorted()).toEqual([".boards.boards.exporting", "boards.boards"]);
  });

  it("says why when the file can't be put in place, and leaves nothing of its own", async () => {
    // A folder where the file goes: the rename is refused.
    const blocked = join(dir, "taken.boards");
    mkdirSync(join(blocked, "inside"), { recursive: true });
    const done = await exportReplacing(blocked, async (path) => {
      writeFileSync(path, "new");
      return { code: 0, output: "" };
    });
    expect(done.ok).toBe(false);
    expect(done.lines).not.toBe("");
    expect(readdirSync(dir).toSorted()).toEqual(["boards.boards", "taken.boards"]);
  });
});
