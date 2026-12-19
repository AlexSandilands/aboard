import { afterEach, describe, expect, it, vi } from "vitest";

// Going to another board loads its own pages (docs/features/boards.md): the page can't change board while open.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function at(pathname: string, search = "", hash = "") {
  vi.resetModules();
  const assign = vi.fn<(url: string) => void>();
  vi.stubGlobal("location", { pathname, search, hash, origin: "http://127.0.0.1:4317" });
  vi.stubGlobal("window", { location: { pathname, search, hash, assign } });
  const { goToBoard } = await import("./boards");
  return { goToBoard, assign };
}

describe("going to another board", () => {
  it("opens its first page, or the same page there with what the address asked for", async () => {
    const { goToBoard, assign } = await at("/b/k3f9x2ab/settings/server", "?tab=1", "#boards");
    goToBoard({ path: "/b/q7m2p4zc/" });
    goToBoard({ path: "/b/q7m2p4zc/" }, { samePage: true });
    expect(assign.mock.calls.map(([url]) => url)).toEqual(["/b/q7m2p4zc/", "/b/q7m2p4zc/settings/server?tab=1#boards"]);
  });

  it("from an address without a board, keeps the page it was on", async () => {
    const { goToBoard, assign } = await at("/stats", "?weeks=4");
    goToBoard({ path: "/b/q7m2p4zc/" }, { samePage: true });
    expect(assign).toHaveBeenCalledWith("/b/q7m2p4zc/stats?weeks=4");
  });
});
