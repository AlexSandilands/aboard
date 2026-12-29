import { afterEach, describe, expect, it, vi } from "vitest";

// Going to another board loads its own pages (docs/features/boards.md): the page can't change board while open.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function at(pathname: string, search = "", hash = "") {
  vi.resetModules();
  const assign = vi.fn<(url: string) => void>();
  const replace = vi.fn<(url: string) => void>();
  vi.stubGlobal("location", { pathname, search, hash, origin: "http://127.0.0.1:4317" });
  vi.stubGlobal("window", { location: { pathname, search, hash, assign, replace } });
  const { goToBoard } = await import("./boards");
  return { goToBoard, assign, replace };
}

describe("going to another board", () => {
  it("opens its first page, or the same page there with what the address asked for", async () => {
    const { goToBoard, assign, replace } = await at("/b/my-work/settings/boards", "?tab=1", "#list");
    goToBoard({ path: "/b/home/" });
    expect(assign.mock.calls).toEqual([["/b/home/"]]);
    // Renamed to that, say: Back doesn't go to the address it no longer has.
    goToBoard({ path: "/b/home/" }, { samePage: true });
    expect(replace.mock.calls).toEqual([["/b/home/settings/boards?tab=1#list"]]);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("from an address without a board, keeps the page it was on", async () => {
    const { goToBoard, replace } = await at("/stats", "?weeks=4");
    goToBoard({ path: "/b/q7m2p4zc/" }, { samePage: true });
    expect(replace).toHaveBeenCalledWith("/b/q7m2p4zc/stats?weeks=4");
  });
});
