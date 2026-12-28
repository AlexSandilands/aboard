import { storageKey, type BroughtBoards } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const result = (id: string, minute: number): BroughtBoards => ({
  boards: [
    {
      id,
      name: id,
      path: `/b/${id}/`,
      archived: false,
      counts: { tasks: 1, projects: 1, images: 0, machineNumbered: 0, sailRuns: 0, notifications: 0 },
      projects: [],
      held: [],
      folders: [],
    },
  ],
  machines: [{ name: "nuc", command: "connect https://cortex.example.com <code>" }],
  worktrees: [{ path: "/old/worktrees/12", changes: 2, unpushed: 0 }],
  backups: [],
  at: `2026-12-10T12:0${minute}:00.000Z`,
});
// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

/** A browser: its storage, which can be full, and its open tabs, each told of what the others store. */
function browser({ full = false } = {}) {
  const data = new Map<string, string>();
  const tabs: ((event: object) => void)[][] = [];
  return {
    data,
    /** Opens the page anew in a tab of its own. */
    page: async () => {
      // Several modules may listen, as in a real window.
      const heard: ((event: object) => void)[] = [];
      const tell = (key: string) =>
        tabs.forEach((tab) => tab !== heard && tab.forEach((listener) => listener({ key })));
      const localStorage = {
        get length() {
          return data.size;
        },
        key: (i: number) => [...data.keys()][i] ?? null,
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (full) throw new Error("QuotaExceededError");
          data.set(key, value);
          tell(key);
        },
        removeItem: (key: string) => {
          data.delete(key);
          tell(key);
        },
      };
      const window = {
        localStorage,
        addEventListener: (type: string, listener: (event: object) => void) => {
          if (type === "storage") heard.push(listener);
        },
      };
      vi.stubGlobal("window", window);
      vi.resetModules();
      const { shownFirst, useAddedBoards } = await import("./addedBoards");
      const { importBoardFile } = await import("./boardFiles");
      tabs.push(heard);
      /** Its calls see its own window, as each tab has one. */
      const inTab = <T>(act: () => T): T => {
        vi.stubGlobal("window", window);
        return act();
      };
      return {
        shown: () => useAddedBoards.getState().added.map(({ id, saved }) => (saved ? id : `${id} (not saved)`)),
        first: () => shownFirst(useAddedBoards.getState()),
        done: (id: string) => inTab(() => useAddedBoards.getState().done(id)),
        add: (brought: BroughtBoards) =>
          inTab(async () => {
            api.mockImplementation((path) =>
              Promise.resolve(path.endsWith("/import") ? brought : { id: "up", missing: [] }),
            );
            const client = new QueryClient();
            const file = new File(["x"], "old.boards");
            const signal = new AbortController().signal;
            await new MutationObserver(client, importBoardFile(client)).mutate({ file, onProgress: () => {}, signal });
          }),
      };
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("what a board file added", () => {
  it("is still there after leaving for another board's page, until the owner is done with it", async () => {
    const { page } = browser();
    await (await page()).add(result("work", 0));
    const back = await page();
    expect(back.first()).toEqual({ id: "work", fileName: "old.boards", brought: result("work", 0), saved: true });
    back.done("work");
    expect((await page()).shown()).toEqual([]);
  });

  it("stays beside what another tab adds, and is only done with by itself, in every tab", async () => {
    const { page } = browser();
    const [one, two] = [await page(), await page()];
    await one.add(result("work", 0));
    await two.add(result("home", 1));
    expect([one.shown(), two.shown()]).toEqual([
      ["work", "home"],
      ["work", "home"],
    ]);
    // Each shows its own first, and Done moves on to the other.
    expect([one.first()?.id, two.first()?.id]).toEqual(["work", "home"]);
    one.done("work");
    expect(one.first()?.id).toBe("home");
    expect([one.shown(), two.shown(), (await page()).shown()]).toEqual([["home"], ["home"], ["home"]]);
  });

  it("says when the browser couldn't store it, as the next page doesn't have it", async () => {
    const { page } = browser({ full: true });
    const here = await page();
    await here.add(result("work", 0));
    expect(here.shown()).toEqual(["work (not saved)"]);
    expect((await page()).shown()).toEqual([]);
  });

  it("keeps one it couldn't store when another tab's comes", async () => {
    const state = browser();
    const here = await state.page();
    const stop = vi.spyOn(state.data, "set").mockImplementationOnce(() => {
      throw new Error("QuotaExceededError");
    });
    await here.add(result("work", 0));
    stop.mockRestore();
    await (await state.page()).add(result("home", 1));
    expect(here.shown()).toEqual(["work (not saved)", "home"]);
  });

  it("keeps what an older version saved, with its held tasks as sentences, and the tasks as data since", async () => {
    const { data, page } = browser();
    const saved = result("work", 0);
    const held = [
      "#12 Old work: held by engine. It comes as the board last knew it.",
      { task: "#13", title: "Other work", machine: null, prefix: null, since: "2026-12-25" },
    ];
    const brought = { ...saved, boards: saved.boards.map((b) => ({ ...b, held })) };
    data.set(storageKey("added-boards:work"), JSON.stringify({ fileName: "old.boards", brought }));
    expect((await page()).first()?.brought.boards[0]?.held).toEqual(held);
  });

  it("leaves out what isn't one", async () => {
    const { data, page } = browser();
    data.set(storageKey("added-boards:a"), JSON.stringify({ fileName: "old.boards", brought: { boards: "2" } }));
    data.set(storageKey("added-boards:b"), "{");
    expect((await page()).shown()).toEqual([]);
  });
});
