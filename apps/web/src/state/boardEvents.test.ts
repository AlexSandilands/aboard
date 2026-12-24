import { BOARDS_PATH, type BoardEvent } from "@repo/contracts";
import { QueryClient } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import type * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The page's event stream (docs/features/live-sync.md): which board it opens on, what each event refetches, and how it
// comes back after the server closed it. `useBoardEvents` runs its effect here as React would, once, with no DOM.

let client: QueryClient;
let cleanups: Array<() => void> = [];

vi.mock("react", async (actual) => ({
  ...(await actual<typeof React>()),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
}));
vi.mock("@tanstack/react-query", async (actual) => ({
  ...(await actual<typeof ReactQuery>()),
  useQueryClient: () => client,
}));

/** An EventSource the test speaks for. */
class FakeSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static opened: FakeSource[] = [];
  readyState = FakeSource.OPEN;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor(readonly url: string) {
    FakeSource.opened.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = FakeSource.CLOSED;
  }
  emit(type: string, data?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
  send(event: BoardEvent) {
    this.emit("message", event);
  }
}

const fetched = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The page at `pathname`, its modules loaded anew, and its stream started. */
async function openPage(pathname: string) {
  vi.resetModules();
  FakeSource.opened = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal("location", { pathname, origin: "http://127.0.0.1:4317", search: "", hash: "" });
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("EventSource", FakeSource);
  vi.stubGlobal("fetch", fetched);
  // Run as a plain function: the mocked useEffect above runs its effect at once, with no component around it.
  const { useBoardEvents: startStream } = await import("./queries");
  startStream();
  return { source: () => FakeSource.opened.at(-1)! };
}

/** Puts `key` in the cache, so whether an event invalidated it shows. */
const cached = (key: readonly unknown[]) => {
  client.setQueryData(key, { cached: true });
  return () => client.getQueryState(key)?.isInvalidated ?? false;
};

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  fetched.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("the page's event stream", () => {
  it("opens on the board the address names", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    expect(source().url).toBe("/b/k3f9x2ab/events");
  });

  it("at an address without a board, opens only once the server said which board the page is on", async () => {
    let answer!: (res: Response) => void;
    fetched.mockImplementation((url) =>
      url === BOARDS_PATH ? new Promise<Response>((resolve) => (answer = resolve)) : Promise.resolve(json({})),
    );
    await openPage("/");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    // Opened now, it would follow the server's default board, which archiving this one changes.
    expect(FakeSource.opened).toEqual([]);
    answer(json({ boards: [], current: "side", canManage: true }));
    await vi.waitFor(() => expect(FakeSource.opened.map((s) => s.url)).toEqual(["/b/side/events"]));
  });

  it("refetches what an event names, and forgets a deleted task's detail", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    source().emit("ready");
    const boards = cached(["boards"]);
    const notifications = cached(["notifications"]);
    client.setQueryData(["task", "t1"], { title: "Gone" });
    const settings = cached(["settings"]);
    const sail = cached(["sail"]);

    source().send({ type: "boards.changed" });
    expect(boards()).toBe(true);
    // Its automations name the other boards.
    expect(sail()).toBe(true);
    expect(notifications()).toBe(false);
    source().send({ type: "task.deleted", taskId: "t1" });
    expect(notifications()).toBe(true);
    expect(client.getQueryData(["task", "t1"])).toBeUndefined();
    expect(settings()).toBe(false);
    // A restore from a backup: everything may be another board's now.
    source().send({ type: "board.reset" });
    expect(settings()).toBe(true);
  });

  it("after the server closed it, asks again for the boards and opens a new one that reads what it missed", async () => {
    vi.useFakeTimers();
    fetched.mockImplementation(() => Promise.resolve(json({})));
    const { source } = await openPage("/b/k3f9x2ab/");
    const first = source();
    first.emit("ready");
    const boards = cached(["boards"]);
    const settings = cached(["settings"]);

    first.close();
    first.emit("error");
    // The board may be gone or archived: the list says so.
    await vi.waitFor(() => expect(boards()).toBe(true));
    expect(settings()).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSource.opened).toHaveLength(2);
    expect(source().url).toBe("/b/k3f9x2ab/events");
    source().emit("ready");
    expect(settings()).toBe(true);
  });
});
