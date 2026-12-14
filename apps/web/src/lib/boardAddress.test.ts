import { storageKey } from "@repo/contracts";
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
});
