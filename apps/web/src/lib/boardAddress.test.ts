import { storageKey, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const at = async (pathname: string) => {
  vi.resetModules();
  vi.stubGlobal("location", { pathname, origin: "http://127.0.0.1:4317" });
  return import("./boardAddress.ts");
};

describe("the board of a page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("is none at the addresses a server always had, so what is stored there is kept", async () => {
    const page = await at("/settings/agents");
    expect(page.onBoard("/api/board")).toBe("/api/board");
    expect(page.boardUrl()).toBe("http://127.0.0.1:4317");
    expect(page.pagePath()).toBe("/settings/agents");
    expect(page.boardStorageKey("board-view")).toBe(storageKey("board-view"));
  });

  it("is the one in the address, for requests, links and what the browser remembers", async () => {
    const page = await at("/b/k3f9x2ab/settings/agents");
    expect(page.onBoard("/events")).toBe("/b/k3f9x2ab/events");
    expect(page.boardUrl()).toBe("http://127.0.0.1:4317/b/k3f9x2ab");
    expect(page.pagePath()).toBe("/settings/agents");
    expect(page.boardStorageKey("board-view")).toBe(storageKey("board-view:k3f9x2ab"));
  });

  it("is named in a prompt that leaves the page, once the server has several", async () => {
    const page = await at("/b/k3f9x2ab/");
    const board = (id: string, name: string) => ({ id, name }) as ListedBoard;
    const list = (...boards: ListedBoard[]) => ({ boards, current: "k3f9x2ab", canManage: true });
    expect(page.forThisBoard("Do it")).toBe("Do it");
    page.tellBoardsApart(list(board("k3f9x2ab", "Personal")));
    expect(page.forThisBoard("Do it")).toBe("Do it");
    page.tellBoardsApart(list(board("aaaaaaaa", "Main"), board("k3f9x2ab", "Personal")));
    const said = page.forThisBoard("Do it");
    expect(said).toMatch(/^Do it\n\nThis is about the board "Personal"\./);
    expect(said).toContain('pass board: "k3f9x2ab"');
    expect(page.forThisBoard(said)).toBe(said);
  });
});
