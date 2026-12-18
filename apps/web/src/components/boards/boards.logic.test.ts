import type { BoardList, ListedBoard } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUGGESTED_HUES } from "../labels/labels.logic";
import {
  nextRowAction,
  boardActions,
  boardDates,
  boardFacts,
  boardGroups,
  boardPlace,
  deleteText,
  isClosed,
  movedHref,
  movedLine,
  movedRestoreWarning,
  nameProblem,
  newBoardColor,
  pageBoard,
  pageTitle,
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

  it("is closed when it was deleted or can't be read, and not when it is archived", () => {
    const page = (id: string) => pageBoard(list([main, old, broken]), id, `/b/${id}`);
    expect(page("personal")).toEqual({ board: null, moveTo: null });
    expect(["personal", "lost0001", "oldwork1"].map((id) => isClosed(page(id)))).toEqual([true, true, false]);
  });

  it("is named by the tab once there are several", () => {
    expect(pageTitle("App", list([main]), "mainmain")).toBe("App");
    expect(pageTitle("App", list([main, personal]), "personal")).toBe("Personal · App");
    expect(pageTitle("App", list([main, personal]), "gonegone")).toBe("App");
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

  it("lists the archived boards by themselves", () => {
    const { active, archived } = boardGroups(list([main, old, broken]));
    expect([ids(active), ids(archived)]).toEqual([["mainmain", "lost0001"], ["oldwork1"]]);
  });

  it("says what is known of a board", () => {
    expect(boardFacts(main, "en-GB")).toEqual(["3 tasks"]);
    expect(boardFacts({ ...old, taskCount: 1 }, "en-GB")).toEqual(["1 task", "Archived 10 Dec 2026"]);
    expect(boardFacts({ ...main, taskCount: 0 }, "en-GB")[0]).toBe("No tasks");
    // One that can't be read has no count.
    expect(boardFacts(broken, "en-GB")).toEqual([]);
    expect(boardDates(main, "en-GB")).toEqual(["Created 10 Dec 2026", "Not used yet"]);
    expect(boardDates({ ...old, lastUsedAt: NOON_ON_THE_10TH }, "en-GB")[1]).toBe("Last used 2h ago");
  });

  it("names the server a board is stored on", () => {
    expect(boardPlace("boards.example.com")).toBe("Stored on boards.example.com, in");
  });

  const can = (which: ListedBoard, boards: BoardList) =>
    Object.entries(boardActions(which, boards))
      .filter(([, allowed]) => allowed)
      .map(([action]) => action);

  it("offers what each board's state allows", () => {
    const boards = list([main, personal, old, broken]);
    expect(can(main, boards)).toEqual(["archive"]);
    expect(can(personal, boards)).toEqual(["open", "archive"]);
    expect(can(old, boards)).toEqual(["open", "restore", "delete"]);
    expect(can(broken, boards)).toEqual(["retry", "delete"]);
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

    it("says where it went in place of when it was archived", () => {
      expect(boardFacts(moving, "en-GB").at(-1)).toBe("Moving to https://cortex.example.com");
      expect(boardFacts(moved, "en-GB").at(-1)).toBe("Moved to https://cortex.example.com/b/abc/");
      expect(movedLine(moved.moved, "en-GB")).toBe(
        "Moved to https://cortex.example.com/b/abc/ on 10 Dec 2026. This copy is read-only: use the board there.",
      );
      expect(movedLine(moving.moved)).toMatch(/^Being moved to https:\/\/cortex.example.com\. It is read-only until/);
    });

    it("links an address, and not a computer's name", () => {
      expect(movedHref("https://cortex.example.com/b/abc/")).toBe("https://cortex.example.com/b/abc/");
      expect(movedHref("studio-mac")).toBeNull();
    });

    it("isn't deleted while it moves, and warns before it is turned back on", () => {
      const boards = list([main, moving, moved]);
      expect(can(moving, boards)).toEqual(["open", "restore"]);
      expect(can(moved, boards)).toEqual(["open", "restore", "delete"]);
      expect(movedRestoreWarning(moved.moved)).toMatch(/changes on either copy don't reach the other/);
      expect(movedRestoreWarning(moving.moved)).toMatch(/^This board is being moved to .+ the move stops/);
    });
  });

  it("keeps the last board that runs", () => {
    expect(can(main, list([main, old]))).toEqual([]);
    expect(can(broken, list([broken, old]))).toEqual(["retry"]);
  });

  it("lets anybody but the owner only open one", () => {
    const boards = list([main, personal, old, broken], { canManage: false });
    expect([main, personal, old, broken].map((b) => can(b, boards))).toEqual([[], ["open"], ["open"], []]);
  });

  it("says what deleting takes along", () => {
    const local = { bucket: false };
    expect(deleteText({ taskCount: 1200 }, local)).toContain(`its ${(1200).toLocaleString()} tasks for good`);
    expect(deleteText({ taskCount: 1 }, local)).toContain("its one task for good");
    expect(deleteText({ taskCount: 0 }, local)).toContain("everything on it for good");
    expect(deleteText({ taskCount: null }, local)).toContain("its tasks for good");
    expect(deleteText({ taskCount: 1 }, local)).not.toContain("bucket");
    const cloud = deleteText({ taskCount: 1 }, { bucket: true });
    expect(cloud).toContain("The bucket keeps its copy for seven more days");
    expect(cloud).not.toContain("worktrees");
    // Its machines stay, for the other boards; a board on another computer leaves its machines to that server.
    expect(cloud).toContain("Its machines keep working for the other boards here");
    expect(deleteText({ taskCount: 1 }, { ...local, elsewhere: true })).not.toContain("machines");
    expect(cloud).not.toContain("disconnects");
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

describe("nextRowAction", () => {
  it("opens one confirmation at a time, and closes it when asked again", () => {
    expect(nextRowAction(null, "delete", false)).toBe("delete");
    expect(nextRowAction("delete", "archive", false)).toBe("archive");
    expect(nextRowAction("delete", "delete", false)).toBeNull();
    expect(nextRowAction("delete", null, false)).toBeNull();
  });

  it("keeps the confirmation whose request is running, so it can't be sent again or lose its answer", () => {
    expect(nextRowAction("delete", null, true)).toBe("delete");
    expect(nextRowAction("delete", "delete", true)).toBe("delete");
    expect(nextRowAction("delete", "archive", true)).toBe("delete");
    // Rename goes through here too: opening its field mid-delete would hide the delete and its refusal.
    expect(nextRowAction<"rename" | "delete">("delete", "rename", true)).toBe("delete");
  });
});
