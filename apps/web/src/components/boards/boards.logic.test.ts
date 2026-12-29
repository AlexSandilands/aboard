import type { BoardList, ListedBoard } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUGGESTED_HUES } from "../labels/labels.logic";
import {
  boardActions,
  boardFacts,
  boardGroups,
  deleteText,
  isClosed,
  mainAction,
  movedHref,
  movedLine,
  movedRestoreWarning,
  nameProblem,
  newBoardColor,
  pageBoard,
  switcherBoards,
} from "./boards.logic";

// A day is the browser's own, so this is made in whatever time zone the test runs in.
const NOON_ON_THE_10TH = new Date(2026, 11, 10, 12).toISOString();

const board = (id: string, name: string, over: Partial<ListedBoard> = {}): ListedBoard => ({
  id,
  name,
  color: 210,
  state: "open",
  error: null,
  isDefault: false,
  createdAt: NOON_ON_THE_10TH,
  lastUsedAt: null,
  archivedAt: null,
  taskCount: 3,
  folder: `/data/boards/${id}`,
  path: `/b/${id}/`,
  ...over,
});
const main = board("mainmain", "Main", { isDefault: true, path: "/" });
const personal = board("personal", "Personal");
const old = board("oldwork1", "Old work", { state: "archived", archivedAt: NOON_ON_THE_10TH });
const broken = board("lost0001", "Side projects", { state: "failed", error: "It isn't there", taskCount: null });

const list = (boards: ListedBoard[], over: Partial<BoardList> = {}): BoardList => ({
  boards,
  current: "mainmain",
  canManage: true,
  ...over,
});
const ids = (boards: ListedBoard[] | null) => boards?.map(({ id }) => id) ?? null;

describe("the board of an open page", () => {
  it("is the one it was opened on, and stays where it is", () => {
    expect(pageBoard(list([main, personal]), "mainmain", "")).toEqual({ board: main, moveTo: null });
    expect(pageBoard(list([main, personal]), "personal", "/b/personal")).toEqual({ board: personal, moveTo: null });
  });

  it("moves to its own address once the address without a board is another board's", () => {
    const archived = { ...main, state: "archived" as const, isDefault: false, path: "/b/mainmain/" };
    const boards = list([archived, { ...personal, isDefault: true, path: "/" }]);
    expect(pageBoard(boards, "mainmain", "").moveTo).toBe("/b/mainmain/");
  });

  it("moves to its new address once it is renamed, unless the desktop app goes by the id in it", () => {
    const renamed = { ...personal, name: "Home", path: "/b/home/" };
    const boards = list([main, renamed]);
    expect(pageBoard(boards, "personal", "/b/old-name").moveTo).toBe("/b/home/");
    expect(pageBoard(boards, "personal", "/b/home").moveTo).toBeNull();
    expect(pageBoard(boards, "personal", "/b/personal", { idStays: true }).moveTo).toBeNull();
    expect(pageBoard(boards, "personal", "/b/old-name", { idStays: true }).moveTo).toBe("/b/personal/");
    // The first board's address has neither.
    expect(pageBoard(boards, "mainmain", "/b/mainmain", { idStays: true }).moveTo).toBe("/");
  });

  it("is closed when it was deleted or can't be read, and not when it is archived", () => {
    const page = (id: string) => pageBoard(list([main, old, broken]), id, `/b/${id}`);
    expect(page("personal")).toEqual({ board: null, moveTo: null });
    expect(["personal", "lost0001", "oldwork1"].map((id) => isClosed(page(id)))).toEqual([true, true, false]);
  });
});

describe("the switcher", () => {
  it("is there once there is another board to go to", () => {
    expect(switcherBoards(list([main]), "mainmain")).toBeNull();
    expect(switcherBoards(list([main, old]), "mainmain")).toBeNull();
    expect(ids(switcherBoards(list([main, personal]), "mainmain"))).toEqual(["mainmain", "personal"]);
  });

  it("leaves archived boards out, but for the one that is open, and keeps one that couldn't be opened", () => {
    const boards = list([main, old, broken]);
    expect(ids(switcherBoards(boards, "mainmain"))).toEqual(["mainmain", "lost0001"]);
    expect(ids(switcherBoards(boards, "oldwork1"))).toEqual(["mainmain", "oldwork1", "lost0001"]);
  });
});

describe("the Boards page", () => {
  beforeEach(() => void vi.useFakeTimers({ now: new Date(2026, 11, 10, 14) }));
  afterEach(() => void vi.useRealTimers());

  it("says the bucket keeps a deleted board's copy for days only when there is one", () => {
    expect(deleteText({ taskCount: 3 }, { bucket: true })).toContain("seven more days");
    expect(deleteText({ taskCount: 3 }, { bucket: false })).not.toContain("seven more days");
  });

  it("lists the archived boards by themselves", () => {
    const { active, archived } = boardGroups(list([main, old, broken]));
    expect([ids(active), ids(archived)]).toEqual([["mainmain", "lost0001"], ["oldwork1"]]);
  });

  const can = (which: ListedBoard, boards: BoardList) =>
    Object.entries(boardActions(which, boards))
      .filter(([, allowed]) => allowed)
      .map(([action]) => action);

  it("offers what each board's state allows", () => {
    const boards = list([main, personal, old, broken]);
    expect(can(main, boards)).toEqual(["edit", "download", "archive"]);
    expect(can(personal, boards)).toEqual(["open", "edit", "download", "archive"]);
    expect(can(old, boards)).toEqual(["open", "download", "restore", "delete"]);
    expect(can(broken, boards)).toEqual(["edit", "retry", "delete"]);
    // An archived board that can't be read either can still be deleted.
    const unread = { ...old, error: "It isn't there" };
    expect(can(unread, list([main, unread]))).toEqual(["restore", "delete"]);
  });

  describe("a board a move archived", () => {
    const moving = {
      ...old,
      moved: { state: "moving" as const, to: "https://cortex.example.com", at: NOON_ON_THE_10TH },
    };
    const moved = {
      ...old,
      moved: { state: "moved" as const, to: "https://cortex.example.com/b/abc/", at: NOON_ON_THE_10TH },
    };

    it("links an address, and not a computer's name", () => {
      expect(movedHref("https://cortex.example.com/b/abc/")).toBe("https://cortex.example.com/b/abc/");
      expect(movedHref("studio-mac")).toBeNull();
    });

    it("says that a computer's own address works only there, once the server moved back to it", () => {
      const own = "http://127.0.0.1:4319";
      const line = (to: string) => movedLine({ state: "moved", to, at: NOON_ON_THE_10TH }, "en-GB");
      expect(line(own)).toMatch(
        /^Moved back to its own computer on 10 Dec 2026\..*127\.0\.0\.1:4319, which works only there\.$/,
      );
      expect(line("https://cortex.example.com")).toMatch(/^Moved to https:\/\/cortex\.example\.com on 10 Dec 2026\./);
    });

    it("isn't deleted or turned on while it moves, and warns before it is turned back on after", () => {
      const boards = list([main, moving, moved]);
      expect(can(moving, boards)).toEqual(["open", "download"]);
      expect(can(moved, boards)).toEqual(["open", "download", "restore", "delete"]);
      expect(movedRestoreWarning(moved.moved)).toMatch(/changes on either copy don't reach the other/);
    });
  });

  it("keeps the last board that runs, and has its menu say why", () => {
    expect(can(main, list([main, old]))).toEqual(["edit", "download", "lastOpen"]);
    expect(can(broken, list([broken, old]))).toEqual(["edit", "retry"]);
    // One that couldn't be opened doesn't run either.
    expect(can(main, list([main, broken, old]))).toEqual(["edit", "download", "lastOpen"]);
    expect(can(broken, list([main, broken]))).toEqual(["edit", "retry", "delete"]);
  });

  it("lets anybody but the owner only open one", () => {
    const boards = list([main, personal, old, broken], { canManage: false });
    expect([main, personal, old, broken].map((b) => can(b, boards))).toEqual([[], ["open"], ["open"], []]);
  });

  it("gives each row one button: try again, then restore, then open", () => {
    const boards = list([main, personal, old, broken]);
    const button = (which: ListedBoard, of = boards) => mainAction(boardActions(which, of));
    expect([main, personal, old, broken].map((b) => button(b))).toEqual([null, "open", "restore", "retry"]);
    // Whoever can't restore an archived board can still open it to read.
    expect(button(old, { ...boards, canManage: false })).toBe("open");
  });

  it("says how many tasks a board has, and when it was last used, archived or moved", () => {
    expect(boardFacts({ ...personal, lastUsedAt: new Date(2026, 11, 10, 13).toISOString() })).toEqual([
      "3 tasks",
      "Last used 1h ago",
    ]);
    expect(boardFacts({ ...personal, taskCount: 0 })).toEqual(["No tasks", "Not used yet"]);
    expect(boardFacts(broken)).toEqual(["Not used yet"]);
    expect(boardFacts({ ...old, taskCount: 1 }, "en-GB")).toEqual(["1 task", "Archived 10 Dec 2026"]);
    const to = (state: "moving" | "moved") => boardFacts({ ...old, moved: { state, to: "nuc", at: NOON_ON_THE_10TH } });
    expect([to("moving")[1], to("moved")[1]]).toEqual(["Moving to nuc", "Moved to nuc"]);
  });

  it("refuses a name another board has, whatever its case", () => {
    expect(nameProblem(" personal ", [main, personal])).toBe('There is a board named "Personal" already.');
    expect(nameProblem("PERSONAL", [main, personal], "personal")).toBeNull();
    expect([nameProblem("", [main]), nameProblem("Work", [main])]).toEqual([null, null]);
  });

  it("gives a new board a colour of its own, one of those to pick from", () => {
    const boards: ListedBoard[] = [];
    for (const hue of SUGGESTED_HUES) {
      boards.push(board(`board${hue}`, `Board ${hue}`, { color: newBoardColor({ boards }) }));
    }
    expect(boards.map(({ color }) => color).toSorted((a, b) => a - b)).toEqual(SUGGESTED_HUES);
    expect(SUGGESTED_HUES).toContain(newBoardColor({ boards }));
  });
});
