import { storageKey, type BroughtBoards } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const brought: BroughtBoards = {
  boards: [],
  machines: [{ name: "nuc", command: "connect https://cortex.example.com <code>" }],
  worktrees: [{ path: "/old/worktrees/12", changes: 2, unpushed: 0 }],
  at: "2026-12-10T12:00:00.000Z",
};
const api = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

/** Opens the page as if anew, in a browser whose localStorage holds `data`. */
async function page(data: Map<string, string>, setItem = (key: string, value: string) => void data.set(key, value)) {
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem,
      removeItem: (key: string) => void data.delete(key),
    },
  });
  vi.resetModules();
  const { useAddedBoards } = await import("./addedBoards");
  const { importBoardFile } = await import("./boardFiles");
  const add = async () => {
    api.mockImplementation((path) => Promise.resolve(path.endsWith("/import") ? brought : { id: "up", missing: [] }));
    const adding = new MutationObserver(new QueryClient(), importBoardFile(new QueryClient()));
    await adding.mutate({ file: new File(["x"], "old.boards"), onProgress: () => {}, signal: AbortSignal.any([]) });
  };
  return { store: useAddedBoards, add };
}

afterEach(() => vi.unstubAllGlobals());

describe("what a board file added", () => {
  it("is still there after leaving for Add machine or another board, until the owner is done with it", async () => {
    const data = new Map<string, string>();
    const first = await page(data);
    await first.add();
    expect(first.store.getState().added).toEqual({ fileName: "old.boards", brought });

    const back = await page(data);
    expect(back.store.getState().added).toEqual({ fileName: "old.boards", brought });
    back.store.getState().done();
    expect((await page(data)).store.getState().added).toBeNull();
  });

  it("shows where the browser can't store it, and nothing for what isn't one", async () => {
    const full = await page(new Map(), () => {
      throw new Error("QuotaExceededError");
    });
    await full.add();
    expect(full.store.getState().added?.brought).toEqual(brought);

    const odd = JSON.stringify({ state: { added: { fileName: "old.boards", brought: { boards: "2" } } }, version: 0 });
    expect((await page(new Map([[storageKey("added-boards"), odd]]))).store.getState().added).toBeNull();
  });
});
