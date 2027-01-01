import { createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

// A rename doesn't load the page anew, so what is being typed on it stays (docs/features/boards.md).

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function at(pathname: string) {
  vi.resetModules();
  const assign = vi.fn<(url: string) => void>();
  const replace = vi.fn<(url: string) => void>();
  vi.stubGlobal("location", { pathname, search: "", hash: "", origin: "http://127.0.0.1:4317" });
  vi.stubGlobal("window", { location: { pathname, search: "", hash: "", assign, replace } });
  return { assign, replace };
}

describe("a board that is renamed while its page is open", () => {
  /** The page's router as router.tsx makes it, on `entries`, the last of which is open. */
  async function open(pathname: string, entries: string[]) {
    const page = await at(pathname);
    const { stayOnBoard } = await import("./boards");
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
    return { ...page, ...address, router, shown, stayOnBoard };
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
});
