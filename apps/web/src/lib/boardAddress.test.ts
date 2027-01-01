import { storageKey, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as BoardAddress from "./boardAddress";

const ORIGIN = "http://127.0.0.1:4317";
let pages = 0;
/** The page at an address, with the board the server wrote in it. The query makes only this module anew, not what it imports. */
const at = async (address: string, inPage?: string) => {
  const { pathname, search, hash } = new URL(address, ORIGIN);
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { pathname, search, hash, origin: ORIGIN });
  if (inPage !== undefined) vi.stubGlobal("document", { querySelector: () => ({ content: inPage }) });
  return (await import(/* @vite-ignore */ `./boardAddress.ts?page=${++pages}`)) as typeof BoardAddress;
};
const board = (id: string, name: string, path = `/b/${name.toLowerCase()}/`) => ({ id, name, path }) as ListedBoard;
const list = (current: string, ...boards: ListedBoard[]) => ({ boards, current, canManage: true });

describe("the board of a page", () => {
  afterEach(() => vi.unstubAllGlobals());

  // A write that goes to another board is the bug: each request names the page's own, by its id.
  it.each([
    { address: "/", inPage: "aaaaaaaa", known: true, id: "aaaaaaaa", pages: "" },
    { address: "/", inPage: "", known: false, id: "mainmain", pages: "" },
    { address: "/b/personal/settings", inPage: "k3f9x2ab", known: true, id: "k3f9x2ab", pages: "/b/personal" },
    // Without one in the page it is found in the server's list, by its id before a name.
    { address: "/b/work/", inPage: "", known: false, id: "personal", pages: "/b/work" },
    { address: "/b/personal/", inPage: "", known: false, id: "personal", pages: "/b/personal" },
    { address: "/b/personal-2/stats", inPage: "", known: false, id: "k3f9x2ab", pages: "/b/personal-2" },
    { address: "/b/k3f9x2ab/", inPage: "", known: false, id: "k3f9x2ab", pages: "/b/k3f9x2ab" },
  ])('at $address with "$inPage" in the page is $id, in its requests and links', async (row) => {
    const boards = [board("personal", "Work"), board("k3f9x2ab", "Personal", "/b/personal-2/")];
    const page = await at(row.address, row.inPage);
    expect(page.boardKnown()).toBe(row.known);
    expect(page.pinBoard(list("mainmain", ...boards))).toBe(row.id);
    expect(page.toBoard("/api/board")).toBe(`/b/${row.id}/api/board`);
    expect(page.onBoard("/settings")).toBe(`${row.pages}/settings`);
    // Links that last and what the browser remembers have the id too, where the address has a board.
    expect(page.boardUrl()).toBe(row.pages ? `${ORIGIN}/b/${row.id}` : ORIGIN);
    expect(page.boardStorageKey("view")).toBe(storageKey(row.pages ? `view:${row.id}` : "view"));
  });

  it("stays the first one the server named, when its default board changes", async () => {
    // archiving the board moved the server's default, and the page's next write went to another.
    const page = await at("/settings/source-control");
    expect(page.toBoard("/api/settings")).toBe("/api/settings");
    expect(page.pinBoard(list("aaaaaaaa"))).toBe("aaaaaaaa");
    expect(page.pinBoard(list("k3f9x2ab"))).toBe("aaaaaaaa");
    expect(page.toBoard("/api/settings")).toBe("/b/aaaaaaaa/api/settings");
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
