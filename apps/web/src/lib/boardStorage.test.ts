import { storageKey, type BoardList, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

// What this browser remembers about a board (state/ui.ts), at an address that has the board's name.

const data = new Map<string, string>();
const PERSONAL = "k3f9x2ab";
const scopeOf = (id: string) => storageKey(`project-scope:${id}`);
const remember = (key: string, projectIds: string[]) =>
  data.set(key, JSON.stringify({ state: { projectIds }, version: 0 }));
const remembered = (key: string) => (data.has(key) ? JSON.parse(data.get(key)!).state.projectIds : null);

/** The page at `/b/<name>/` as it starts, with the board Vite or the server wrote in it. */
async function open(name: string, inPage: string) {
  vi.resetModules();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  vi.stubGlobal("window", { localStorage });
  vi.stubGlobal("location", { pathname: `/b/${name}/`, search: "", hash: "", origin: "http://127.0.0.1:5317" });
  vi.stubGlobal("document", { querySelector: () => ({ content: inPage }) });
  const { useProjectScope } = await import("~/state/ui");
  const { pinBoard } = await import("./boardAddress");
  const { restoreBoardScope } = await import("~/components/board/projectScopeRestore");
  const listed = (path: string): BoardList => ({
    boards: [{ id: PERSONAL, name: "Personal", path } as ListedBoard],
    current: "mainmain",
    canManage: true,
  });
  return { scope: useProjectScope, pinBoard, restoreBoardScope, listed };
}

describe("what is remembered about a board", () => {
  afterEach(() => {
    data.clear();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("is under its id at once when the page says which board it is", async () => {
    remember(scopeOf(PERSONAL), ["a"]);
    const { scope, restoreBoardScope } = await open("personal", PERSONAL);
    expect(scope.getState().projectIds).toEqual(["a"]);
    expect(restoreBoardScope("/", {})).toBe("a");
    scope.getState().setProjectIds(["b"]);
    expect(remembered(scopeOf(PERSONAL))).toEqual(["b"]);
  });

  it("is never under its name when the page doesn't, and is read once the server has said", async () => {
    remember(scopeOf(PERSONAL), ["a"]);
    // Left by whatever had the name before.
    remember(scopeOf("personal"), ["theirs"]);
    const { scope, pinBoard, restoreBoardScope, listed } = await open("personal", "");
    expect(scope.getState().projectIds).toEqual([]);
    expect(restoreBoardScope("/", {})).toBeUndefined();
    scope.getState().setProjectIds([]);
    pinBoard(listed("/b/personal/"));
    expect(scope.getState().projectIds).toEqual(["a"]);
    expect(restoreBoardScope("/", {})).toBe("a");
    scope.getState().setProjectIds(["b"]);
    expect([remembered(scopeOf(PERSONAL)), remembered(scopeOf("personal"))]).toEqual([["b"], ["theirs"]]);

    // Renamed, and once more served without its board.
    const renamed = await open("home", "");
    renamed.pinBoard(renamed.listed("/b/home/"));
    expect(renamed.scope.getState().projectIds).toEqual(["b"]);
    expect([...data.keys()].filter((key) => key.includes("home"))).toEqual([]);
  });

  it("is nothing at an address that is no board's", async () => {
    const { scope, pinBoard, listed } = await open("gone", "");
    pinBoard(listed("/b/personal/"));
    scope.getState().setProjectIds(["a"]);
    expect([...data.keys()]).toEqual([]);
  });
});
