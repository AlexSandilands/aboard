import { storageKey, type DesktopBoardChoice, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "http://127.0.0.1:4317";
/** The page at an address, with the board the server wrote in it. */
const at = async (address: string, inPage?: string) => {
  vi.resetModules();
  const { pathname, search, hash } = new URL(address, ORIGIN);
  vi.stubGlobal("location", { pathname, search, hash, origin: ORIGIN });
  if (inPage !== undefined) vi.stubGlobal("document", { querySelector: () => ({ content: inPage }) });
  return import("./boardAddress.ts");
};
const board = (id: string, name: string, path = `/b/${name.toLowerCase()}/`) => ({ id, name, path }) as ListedBoard;
const list = (current: string, ...boards: ListedBoard[]) => ({ boards, current, canManage: true });

describe("the board of a page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("is none at the addresses a server always had, so what is stored there is kept", async () => {
    const page = await at("/settings/providers");
    expect(page.onBoard("/api/board")).toBe("/api/board");
    expect(page.boardUrl()).toBe("http://127.0.0.1:4317");
    expect(page.pagePath()).toBe("/settings/providers");
    expect(page.boardStorageKey("board-view")).toBe(storageKey("board-view"));
  });

  it("is named in requests from an address without one once the server has said which it is", async () => {
    // archiving the board moved the server's default, and the page's next write went to another.
    const page = await at("/settings/source-control");
    expect(page.boardKnown()).toBe(false);
    expect(page.toBoard("/api/settings")).toBe("/api/settings");
    expect(page.pinBoard(list("aaaaaaaa"))).toBe("aaaaaaaa");
    expect(page.toBoard("/api/settings")).toBe("/b/aaaaaaaa/api/settings");
    // The first answer stands: a later one is about the server's new default, not this page.
    expect(page.pinBoard(list("k3f9x2ab"))).toBe("aaaaaaaa");
    expect(page.toBoard("/events")).toBe("/b/aaaaaaaa/events");
    // Pages keep their address.
    expect(page.onBoard("/settings")).toBe("/settings");
  });

  it("is known at once when the server wrote it in the page", async () => {
    const page = await at("/", "aaaaaaaa");
    expect(page.boardKnown()).toBe(true);
    expect(page.toBoard("/api/board")).toBe("/b/aaaaaaaa/api/board");
    expect(page.boardUrl()).toBe(ORIGIN);
    // Vite serves the page as it is, with nothing in it.
    expect((await at("/", "")).boardKnown()).toBe(false);
  });

  it("has its name in front of its pages, and its id for requests, links and what the browser remembers", async () => {
    const page = await at("/b/personal/settings/providers", "k3f9x2ab");
    expect(page.boardKnown()).toBe(true);
    expect(page.onBoard("/settings")).toBe("/b/personal/settings");
    expect(page.pagePath()).toBe("/settings/providers");
    expect(page.toBoard("/events")).toBe("/b/k3f9x2ab/events");
    expect(page.boardUrl()).toBe(`${ORIGIN}/b/k3f9x2ab`);
    expect(page.boardStorageKey("board-view")).toBe(storageKey("board-view:k3f9x2ab"));
  });

  it("remembers the same under another name, and where the address had the id", async () => {
    const keys = [];
    for (const address of ["/b/k3f9x2ab/", "/b/personal/", "/b/home/"]) {
      keys.push((await at(address, "k3f9x2ab")).boardStorageKey("project-scope"));
    }
    expect(new Set(keys)).toEqual(new Set([storageKey("project-scope:k3f9x2ab")]));
  });

  it("is found in the server's list when the page has none, by its id before a name", async () => {
    vi.stubGlobal("window", {});
    const boards = [board("personal", "Work"), board("k3f9x2ab", "Personal", "/b/personal-2/")];
    for (const [address, id] of [
      ["/b/work/", "personal"],
      ["/b/personal/", "personal"],
      ["/b/personal-2/stats", "k3f9x2ab"],
      ["/b/k3f9x2ab/", "k3f9x2ab"],
    ] as const) {
      const page = await at(address, "");
      expect(page.boardKnown()).toBe(false);
      expect([address, page.pinBoard(list("mainmain", ...boards))]).toEqual([address, id]);
      expect(page.toBoard("/api/board")).toBe(`/b/${id}/api/board`);
    }
  });

  it("is none for an address that is no board's, whose requests never reach the default one", async () => {
    const page = await at("/b/gone/", "");
    const others = list("mainmain", board("mainmain", "Main", "/"));
    expect(page.pinBoard(others)).toBe("");
    expect(page.boardKnown()).toBe(true);
    expect(page.toBoard("/api/board")).toBe("/b/gone/api/board");
    expect(page.boardCame(others)).toBe(false);
    // A board got that name since: only a load puts the page on it.
    const now = list("mainmain", ...others.boards, board("k3f9x2ab", "Gone"));
    expect(page.pinBoard(now)).toBe("");
    expect(page.boardCame(now)).toBe(true);
    expect((await at("/b/gone/", "k3f9x2ab")).boardCame(now)).toBe(false);
  });

  describe("in the desktop app", () => {
    const inApp = (bridge: Record<string, unknown>) => {
      const replaceState = vi.fn<History["replaceState"]>();
      vi.stubGlobal("window", { desktopBridge: bridge });
      vi.stubGlobal("history", { state: { key: "a" }, replaceState });
      return replaceState;
    };

    it("is told by its id, while the address keeps the name", async () => {
      const boardShown = vi.fn<(choice: DesktopBoardChoice) => void>();
      const replaceState = inApp({ boardShown });
      const page = await at("/b/personal/?task=3", "k3f9x2ab");
      page.tellDesktopBoard();
      expect(boardShown.mock.calls).toEqual([[{ board: "k3f9x2ab" }]]);
      expect(replaceState).not.toHaveBeenCalled();
      expect(page.idStaysInAddress).toBe(false);
      // The app reads the default board from an address without one, and there is nothing to say of one that isn't here.
      (await at("/", "mainmain")).tellDesktopBoard();
      (await at("/b/gone/", "")).tellDesktopBoard();
      expect(boardShown).toHaveBeenCalledTimes(1);
    });

    it("is told once the server's list has said, when the page was served without its board", async () => {
      const boardShown = vi.fn<(choice: DesktopBoardChoice) => void>();
      inApp({ boardShown });
      const page = await at("/b/personal/", "");
      const found = vi.fn<() => void>();
      page.onBoardFound(found);
      page.tellDesktopBoard();
      expect(boardShown).not.toHaveBeenCalled();
      page.pinBoard(list("mainmain", board("k3f9x2ab", "Personal")));
      page.pinBoard(list("mainmain", board("k3f9x2ab", "Personal")));
      expect(boardShown.mock.calls).toEqual([[{ board: "k3f9x2ab" }]]);
      expect(found).toHaveBeenCalledTimes(1);
    });

    it("stays in the address by its id for an app from before names", async () => {
      const replaceState = inApp({});
      const page = await at("/b/personal/settings?task=3#plan", "k3f9x2ab");
      expect(replaceState.mock.calls).toEqual([[{ key: "a" }, "", "/b/k3f9x2ab/settings?task=3#plan"]]);
      expect(page.boardBase()).toBe("/b/k3f9x2ab");
      expect(page.idStaysInAddress).toBe(true);
      page.tellDesktopBoard();
      await at("/b/k3f9x2ab/", "k3f9x2ab");
      await at("/settings", "mainmain");
      expect(replaceState).toHaveBeenCalledTimes(1);
    });
  });

  it("is named in a prompt that leaves the page, once the server has several", async () => {
    const page = await at("/b/personal/", "k3f9x2ab");
    const [main, personal] = [board("aaaaaaaa", "Main", "/"), board("k3f9x2ab", "Personal")];
    expect(page.forThisBoard("Do it")).toBe("Do it");
    page.tellBoardsApart(list("k3f9x2ab", personal));
    expect(page.forThisBoard("Do it")).toBe("Do it");
    page.tellBoardsApart(list("k3f9x2ab", main, personal));
    const said = page.forThisBoard("Do it");
    expect(said).toMatch(/^Do it\n\nThis is about the board "Personal"\./);
    expect(said).toContain('pass board: "k3f9x2ab"');
    expect(page.forThisBoard(said)).toBe(said);
  });
});
