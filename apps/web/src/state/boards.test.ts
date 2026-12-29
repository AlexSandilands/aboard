import { createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

// Going to another board loads its own pages, and a rename doesn't (docs/features/boards.md).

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

describe("a board that is renamed while its page is open", () => {
  /** The page's router as router.tsx makes it, on `entries`, the last of which is open. */
  async function open(pathname: string, entries: string[]) {
    const page = await at(pathname);
    const { stayOnBoard, keepAddress } = await import("./boards");
    const address = await import("~/lib/boardAddress");
    const rootRoute = createRootRoute();
    const base = address.boardBase();
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: entries }),
      basepath: base || "/",
      rewrite: base ? address.withoutBoard : undefined,
      routeTree: rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: "/" }),
        createRoute({ getParentRoute: () => rootRoute, path: "/stats" }),
      ]),
    });
    const shown = () => {
      router.updateLatestLocation();
      return [router.history.location.href, router.latestLocation.pathname];
    };
    return { ...page, ...address, router, shown, keepAddress, stayOnBoard };
  }

  it("keeps the page, with what is being typed on it, and changes the address in place", async () => {
    const page = await open("/b/personal/stats", ["/b/personal/?task=3", "/b/personal/stats?weeks=4#top"]);
    expect(page.shown()).toEqual(["/b/personal/stats?weeks=4#top", "/stats"]);
    page.stayOnBoard(page.router, "/b/home/");
    expect(page.shown()).toEqual(["/b/home/stats?weeks=4#top", "/stats"]);
    expect(page.replace).not.toHaveBeenCalled();
    expect(page.assign).not.toHaveBeenCalled();
    // Nor does it scroll to the anchor again.
    expect(page.router.history.location.state).toMatchObject({ __hashScrollIntoViewOptions: false });
    // Links on the page have the new name too.
    expect(page.router.buildLocation({ to: "/" }).publicHref).toBe("/b/home/");
    expect(page.onBoard("/settings")).toBe("/b/home/settings");
  });

  it("goes Back to a page from before under its new name", async () => {
    const page = await open("/b/personal/stats", ["/b/personal/?task=3", "/b/personal/stats"]);
    page.stayOnBoard(page.router, "/b/home/");
    page.router.history.back();
    // Known for the board's own page at once, whatever the address says.
    expect(page.shown()).toEqual(["/b/personal/?task=3", "/"]);
    page.keepAddress(page.router);
    expect(page.shown()).toEqual(["/b/home/?task=3", "/"]);
  });

  it("loads the page anew when it gets a board in its address or loses it", async () => {
    const first = await open("/stats", ["/stats"]);
    first.keepAddress(first.router);
    first.stayOnBoard(first.router, "/b/main/");
    expect(first.replace.mock.calls).toEqual([["/b/main/stats"]]);
    const back = await open("/b/main/stats", ["/b/main/stats"]);
    back.stayOnBoard(back.router, "/");
    expect(back.replace.mock.calls).toEqual([["/stats"]]);
  });
});
