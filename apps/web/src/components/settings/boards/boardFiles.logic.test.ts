import {
  type Backups,
  FIRST_RUN_FROM,
  MOVE_PART_BYTES,
  OLD_BOARDS_FIRST_RUN_PATH,
  type OldBoardsView,
} from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  backupsLeft,
  bringBody,
  fileBoardLine,
  fileProblem,
  boardLines,
  heldLists,
  leftOutLine,
  oldBoardsLeft,
  oldBoardsOffer,
  oldBoardsState,
  openedByFirstRun,
  partRange,
  pausesSail,
  readBoardFileHeader,
  sizeLine,
  uploadParts,
} from "./boardFiles.logic";

describe("partRange", () => {
  it("cuts a file into move parts, the last one short", () => {
    const size = MOVE_PART_BYTES * 2 + 10;
    expect(partRange(0, size)).toEqual({ start: 0, end: MOVE_PART_BYTES });
    expect(partRange(2, size)).toEqual({ start: MOVE_PART_BYTES * 2, end: size });
  });
});

describe("backupsLeft", () => {
  it("asks for a backup to be connected again until Cortex has one", () => {
    const repository = { name: "acme/backup" } as Backups["repository"];
    expect(backupsLeft(["acme/boards"], undefined)).toEqual(["acme/boards"]);
    expect(backupsLeft(["acme/boards"], { repository: null })).toEqual(["acme/boards"]);
    expect(backupsLeft(["acme/boards"], { repository })).toEqual([]);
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
    const { boards } = await readBoardFileHeader(boardFile());
    expect(boards.map(({ name }) => name)).toEqual(["Work"]);
    expect(fileBoardLine(boards[0]!)).toBe("184 tasks in 5 projects");
    const held = Array.from({ length: 900 }, (_, i) => `Task ${i} ${"é".repeat(400)}`);
    const long = await readBoardFileHeader(boardFile({}, { board: { held } }));
    expect(long.boards[0]!.held).toEqual(held);
  });

  it("goes by the size of a board whose file doesn't say what it holds", async () => {
    const { boards } = await readBoardFileHeader(boardFile({}, { board: { counts: undefined, sail: undefined } }));
    expect(fileBoardLine(boards[0]!)).toBe("20 B");
    expect(pausesSail("off", boards)).toBe(true);
  });

  it("refuses what isn't a board file, one of a newer version and one cut short, before anything is uploaded", async () => {
    await expect(readBoardFileHeader(new Blob(['{"tasks":[]}\n']))).rejects.toThrow(/isn't a board file/);
    await expect(readBoardFileHeader(new Blob(["\u0000PNG"]))).rejects.toThrow(/isn't a board file/);
    await expect(readBoardFileHeader(boardFile({ version: 2 }))).rejects.toThrow(/newer version/);
    await expect(readBoardFileHeader(boardFile({}, { body: 19 }))).rejects.toThrow(/cut short/);
    await expect(readBoardFileHeader(boardFile().slice(0, 100))).rejects.toThrow(/cut short/);
  });
});

describe("boardLines", () => {
  const lines = (n: number, of: string) => Array.from({ length: n }, (_, i) => `${of} ${i + 1}`);

  it("folds more than three lines of a kind", () => {
    const few = { notes: lines(3, "note"), folders: lines(3, "folder") };
    expect(boardLines(few, { dismissing: false })).toEqual({ shown: [...few.notes, ...few.folders], folded: [] });
    const many = { notes: lines(4, "note"), folders: lines(5, "folder") };
    expect(boardLines(many, { dismissing: false })).toEqual({
      shown: [],
      folded: [
        { label: "4 notes on its projects and tasks", lines: many.notes },
        { label: "5 project folders to check", lines: many.folders },
      ],
    });
  });

  it("never folds a folder's line where dismissing says it was read", () => {
    const many = { notes: lines(4, "note"), folders: lines(20, "folder") };
    const { shown, folded } = boardLines(many, { dismissing: true });
    expect(shown).toEqual(many.folders);
    expect(folded.map(({ label }) => label)).toEqual(["4 notes on its projects and tasks"]);
  });
});

describe("the tasks machines held", () => {
  const task = (n: number, machine: string | null, prefix = machine && machine[0]!.toUpperCase()) => ({
    task: `#${n}`,
    title: `Task ${n}`,
    machine,
    prefix,
    since: "2026-12-25",
  });

  it("says how many and what holds for them once, then each task", () => {
    expect(heldLists([])).toEqual([]);
    expect(heldLists([task(1, "engine")], new Date("2027-01-10T12:00:00Z"), "en-GB")).toEqual([
      {
        label: "1 task was held by engine",
        explanation: "It comes as the board last knew it: changes made on engine after that aren't brought.",
        groups: [{ rows: [{ number: "#1", title: "Task 1", detail: "since 25 Dec 2026" }] }],
      },
    ]);
  });

  it("leaves out this year", () => {
    const [list] = heldLists([task(1, "engine")], new Date("2026-12-26T12:00:00Z"), "en-GB");
    expect(list!.groups[0]!.rows[0]!.detail).toBe("since 25 Dec");
  });

  it("groups them by machine, a removed one too", () => {
    const [list] = heldLists([task(1, "engine"), task(2, null), task(3, "engine")]);
    expect(list!.label).toBe("3 tasks were held by 2 machines");
    expect(list!.groups.map(({ heading, rows }) => [heading, rows.map((r) => r.number)])).toEqual([
      ["2 tasks on engine", ["#1", "#3"]],
      ["1 task on a machine that was removed", ["#2"]],
    ]);
  });

  it("tells two machines of one name apart", () => {
    const [list] = heldLists([task(1, "engine", "E"), task(2, "engine", "EN"), task(3, "nuc"), task(4, "engine", "E")]);
    expect(list!.label).toBe("4 tasks were held by 3 machines");
    expect(list!.groups.map(({ heading, rows }) => [heading, rows.map((r) => r.number)])).toEqual([
      ["2 tasks on engine (E)", ["#1", "#4"]],
      ["1 task on engine (EN)", ["#2"]],
      ["1 task on nuc", ["#3"]],
    ]);
  });

  it("still shows sentences: what was asked of a task, and an older version's saved result", () => {
    const lists = heldLists([task(1, "engine"), "#E7 Copy: you asked to delete it", "2 more notes on held tasks"]);
    expect(lists).toHaveLength(2);
    expect(lists[1]).toEqual({
      label: "2 notes on held tasks: some may need doing again here",
      groups: [
        { rows: [{ number: "#E7", title: "Copy: you asked to delete it" }, { title: "2 more notes on held tasks" }] },
      ],
    });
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

describe("the line of the old boards", () => {
  const board = (tasks: number) => ({ counts: { tasks } });
  type Found = Extract<OldBoardsView, { found: true }>;
  const found = (report: object = {}, over: object = {}) =>
    ({
      found: true,
      report: { refusal: null, boards: [board(184), board(30)], unreadable: [], ...report },
      brought: null,
      removed: false,
      warnings: [],
      ...over,
    }) as unknown as Found;
  const brought = (over: object = {}) =>
    ({
      boards: [
        { held: [], folders: [] },
        { held: [], folders: [] },
      ],
      machines: [],
      worktrees: [],
      backups: [],
      ...over,
    }) as unknown as NonNullable<Found["brought"]>;
  const read = (data: OldBoardsView | undefined, error: Error | null = null) => oldBoardsState({ data, error });

  it("follows the folder: being read, can't be, refused, ready and brought", () => {
    expect(read(undefined)).toBe("reading");
    expect(read(undefined, new Error("offline"))).toBe("failed");
    expect(read(found({ refusal: "Its server runs", boards: [] }))).toBe("refused");
    expect(read(found())).toBe("ready");
    // Read once, a failed refresh doesn't take it away.
    expect(read(found(), new Error("offline"))).toBe("ready");
    // Kept while something is left to do, with the folder or without; then the server finds nothing.
    expect(read(found({}, { brought: brought() }))).toBe("brought");
    expect(read(found({}, { brought: brought(), removed: true }))).toBe("brought");
  });

  it("isn't there when there is nothing to do", () => {
    expect(read({ found: false, dataDir: null })).toBeNull();
    expect(read(found({ boards: [], movedAlready: ["Main"] }))).toBeNull();
    // A board nobody can read is the owner's to know of.
    expect(read(found({ boards: [], unreadable: ["Main: gone"] }))).toBe("ready");
  });

  it("offers them with how many there are", () => {
    expect(oldBoardsOffer(found().report)).toEqual({
      title: "Bring in your boards from before Cortex?",
      line: "2 boards with 214 tasks are still in the old folder on this computer.",
    });
    expect(oldBoardsOffer(found({ boards: [board(1)] }).report)).toEqual({
      title: "Bring in your board from before Cortex?",
      line: "1 board with 1 task is still in the old folder on this computer.",
    });
    expect(oldBoardsOffer(found({ boards: [], unreadable: ["Main: gone"] }).report).title).toBe(
      "Your old board can't be read",
    );
  });

  it("then says what is left", () => {
    const left = (what: object, removed = false, unreadable = 0) =>
      oldBoardsLeft(brought(what), { removed, unreadable }).line;
    expect(oldBoardsLeft(brought(), { removed: false, unreadable: 0 })).toEqual({
      title: "Your 2 old boards are here",
      line: "The old folder is still on this computer.",
    });
    expect(left({ backups: ["acme/boards"] }, true)).toBe("The backup to GitHub has to be connected again.");
    expect(left({ machines: [{}] })).toBe("1 machine still has to join, and the old folder is still on this computer.");
    expect(left({ machines: [{}, {}], worktrees: [{}] }, false, 1)).toBe(
      "2 machines still have to join, 1 board couldn't be read, 1 worktree has work that isn't committed or pushed, and the old folder is still on this computer.",
    );
    // The worktrees went with the folder.
    expect(left({ worktrees: [{}], boards: [{ held: ["x"], folders: ["y", "z"] }] }, true)).toBe(
      "There is 1 note to read on tasks a machine held, and 2 project folders aren't set.",
    );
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

describe("a first run's bring", () => {
  it("is asked for only by the address the desktop's first run opens", () => {
    const search = Object.fromEntries(new URL(`http://x/${OLD_BOARDS_FIRST_RUN_PATH}`).searchParams);
    expect(openedByFirstRun(search)).toBe(true);
    expect(openedByFirstRun({ from: FIRST_RUN_FROM, project: "p" })).toBe(true);
    expect(openedByFirstRun({})).toBe(false);
    expect(openedByFirstRun({ from: "somewhere-else" })).toBe(false);
  });

  it("sends replaceStarter only then, and an empty body otherwise", () => {
    expect(bringBody(true)).toEqual({ replaceStarter: true });
    expect(bringBody(false)).toEqual({});
  });
});
