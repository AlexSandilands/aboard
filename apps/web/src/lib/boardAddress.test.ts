import { storageKey, type ListedBoard } from "@repo/contracts";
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
});
