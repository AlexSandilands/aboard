import { type Backups, FIRST_RUN_FROM, OLD_BOARDS_FIRST_RUN_PATH, type OldBoardsView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  backupsLeft,
  bringBody,
  boardLines,
  heldLists,
  leftOutLine,
  oldBoardsLeft,
  oldBoardsOffer,
  oldBoardsState,
  openedByFirstRun,
} from "./boardFiles.logic";

describe("backupsLeft", () => {
  it("asks for a backup to be connected again until Cortex has one", () => {
    const repository = { name: "acme/backup" } as Backups["repository"];
    expect(backupsLeft(["acme/boards"], undefined)).toEqual(["acme/boards"]);
    expect(backupsLeft(["acme/boards"], { repository: null })).toEqual(["acme/boards"]);
    expect(backupsLeft(["acme/boards"], { repository })).toEqual([]);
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
