import {
  fileBoardLine,
  fileProblem,
  MOVE_PART_BYTES,
  partRange,
  pausesSail,
  readBoardFileHeader,
  sizeLine,
  uploadParts,
} from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";

describe("partRange", () => {
  it("cuts a file into move parts, the last one short", () => {
    const size = MOVE_PART_BYTES * 2 + 10;
    expect(partRange(0, size)).toEqual({ start: 0, end: MOVE_PART_BYTES });
    expect(partRange(2, size)).toEqual({ start: MOVE_PART_BYTES * 2, end: size });
  });
});

describe("uploadParts", () => {
  const upload = (send: (index: number) => Promise<unknown>, signal = new AbortController().signal) => {
    const progress: number[] = [];
    const refused = (error: unknown) => (error as Error).message === "refused";
    const done = uploadParts({ missing: [0, 1], send, refused, signal, onProgress: (n) => progress.push(n) });
    return { done, progress };
  };

  it("sends a part that got lost again, and gives up on one that is refused or keeps failing", async () => {
    let lost = 2;
    const flaky = vi.fn<() => Promise<unknown>>(() =>
      lost-- > 0 ? Promise.reject(new Error("offline")) : Promise.resolve(),
    );
    const { done, progress } = upload(flaky);
    await done;
    expect([flaky.mock.calls.length, progress]).toEqual([4, [0.5, 1]]);
    const refused = vi.fn<() => Promise<unknown>>(() => Promise.reject(new Error("refused")));
    await expect(upload(refused).done).rejects.toThrow("refused");
    expect(refused).toHaveBeenCalledTimes(1);
    const offline = vi.fn<() => Promise<unknown>>(() => Promise.reject(new Error("offline")));
    await expect(upload(offline).done).rejects.toThrow("offline");
    expect(offline).toHaveBeenCalledTimes(3);
  });

  it("stops once it is cancelled, even as the last part arrives, so its boards aren't built", async () => {
    for (const at of [0, 1]) {
      const cancel = new AbortController();
      const send = vi.fn<(index: number) => Promise<unknown>>((index) => {
        if (index === at) cancel.abort();
        return Promise.resolve();
      });
      await expect(upload(send, cancel.signal).done).rejects.toMatchObject({ name: "AbortError" });
      expect(send).toHaveBeenCalledTimes(at + 1);
    }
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

const readHeader = (file: Blob) =>
  readBoardFileHeader({
    size: file.size,
    read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
    text: (blocks) => Buffer.concat(blocks).toString("utf8"),
  });

/** A board file as the server writes one: the header's line, then its boards' bytes. */
function boardFile(
  change: Record<string, unknown> = {},
  { body = 20, board = {} }: { body?: number; board?: object } = {},
): Blob {
  const header = {
    format: "boards",
    version: 1,
    id: "abcdefghijklmnop",
    app: "x",
    appVersion: "1.0.0",
    createdAt: "2026-12-24T00:00:00.000Z",
    from: "cortex",
    computer: null,
    runners: [],
    machines: [],
    worktrees: [],
    backups: [],
    boards: [
      {
        name: "Work",
        color: 20,
        archived: false,
        counts: { tasks: 184, projects: 5 },
        sail: false,
        dump: { bytes: 20, sha256: "a".repeat(64) },
        images: [],
        folders: [],
        held: [],
        ...board,
      },
    ],
    ...change,
  };
  return new Blob([`${JSON.stringify(header)}\n`, "x".repeat(body)]);
}

describe("readBoardFileHeader", () => {
  it("says what is in a board file from its first line, however long that is", async () => {
    const { boards } = await readHeader(boardFile());
    expect(boards.map(({ name }) => name)).toEqual(["Work"]);
    expect(fileBoardLine(boards[0]!)).toBe("184 tasks in 5 projects");
    const held = Array.from({ length: 900 }, (_, i) => `Task ${i} ${"é".repeat(400)}`);
    const long = await readHeader(boardFile({}, { board: { held } }));
    expect(long.boards[0]!.held).toEqual(held);
  });

  it("goes by the size of a board whose file doesn't say what it holds", async () => {
    const { boards } = await readHeader(boardFile({}, { board: { counts: undefined, sail: undefined } }));
    expect(fileBoardLine(boards[0]!)).toBe("20 B");
    expect(pausesSail("off", boards)).toBe(true);
  });

  it("refuses what isn't a board file, one of a newer version and one cut short, before anything is uploaded", async () => {
    await expect(readHeader(new Blob(['{"tasks":[]}\n']))).rejects.toThrow(/isn't a board file/);
    await expect(readHeader(new Blob(["\u0000PNG"]))).rejects.toThrow(/isn't a board file/);
    await expect(readHeader(boardFile({ version: 2 }))).rejects.toThrow(/newer version/);
    await expect(readHeader(boardFile({}, { body: 19 }))).rejects.toThrow(/cut short/);
    await expect(readHeader(boardFile().slice(0, 100))).rejects.toThrow(/cut short/);
  });
});

describe("pausesSail", () => {
  it("is so where Sail is on here or on a board that comes, and never where it is paused already", () => {
    const [on, off] = [[{ sail: false }, { sail: true }], [{ sail: false }]];
    expect([pausesSail("on", off), pausesSail("off", on), pausesSail("off", off)]).toEqual([true, true, false]);
    expect([pausesSail("paused", on), pausesSail("paused", off)]).toEqual([false, false]);
    // Not known yet: said rather than left out.
    expect(pausesSail(undefined, off)).toBe(true);
  });
});
