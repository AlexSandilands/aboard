import { BOARDS_PATH, type BoardEvent, type BoardSnapshot, type TaskSummary } from "@repo/contracts";
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import type * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryDefaults } from "./queryDefaults";

// The page's event stream (docs/features/live-sync.md): which board it opens on, what each event refetches, and how it
// comes back after the server closed it. `useBoardEvents` runs its effect here as React would, once, with no DOM.

let client: QueryClient;
let cleanups: Array<() => void> = [];

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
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
  /** What a new one connects to; without it, the test says itself what each does. */
  static network: ((source: FakeSource) => void) | null = null;
  readyState = FakeSource.CONNECTING;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor(readonly url: string) {
    FakeSource.opened.push(this);
    FakeSource.network?.(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = FakeSource.CLOSED;
  }
  emit(type: string, data: unknown = {}) {
    if (type === "ready") this.readyState = FakeSource.OPEN;
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
  send(event: BoardEvent) {
    this.emit("message", event);
  }
}

const fetched = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * The page at `pathname`, its modules loaded anew, and its stream started. At an address with a board the server wrote
 * its id in the page.
 */
async function openPage(pathname: string) {
  vi.resetModules();
  FakeSource.opened = [];
  FakeSource.network = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal("location", { pathname, origin: "http://127.0.0.1:4317", search: "", hash: "" });
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {} });
  network = new Map();
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: () => void) => network.set(type, listener),
    removeEventListener: (type: string) => network.delete(type),
  });
  vi.stubGlobal("EventSource", FakeSource);
  page = { hidden: false, listeners: new Set() };
  vi.stubGlobal("document", {
    querySelector: () => (pathname.startsWith("/b/") ? { content: "k3f9x2ab" } : null),
    get hidden() {
      return page.hidden;
    },
    hasFocus: () => !page.hidden,
    addEventListener: (_type: string, listener: () => void) => page.listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => page.listeners.delete(listener),
  });
  vi.stubGlobal("fetch", fetched);
  // Run as a plain function: the mocked useEffect above runs its effect at once, with no component around it.
  const { useBoardEvents: startStream } = await import("./queries");
  startStream();
  return { source: () => FakeSource.opened.at(-1)! };
}

/** What the page does when the browser says it is `offline` or `online`. */
let network: Map<string, () => void>;
let page: { hidden: boolean; listeners: Set<() => void> };
const setHidden = (hidden: boolean) => {
  page.hidden = hidden;
  for (const listener of page.listeners) listener();
};

/** Puts `key` in the cache, so whether an event invalidated it shows. */
const cached = (key: readonly unknown[]) => {
  client.setQueryData(key, { cached: true });
  return () => client.getQueryState(key)?.isInvalidated ?? false;
};

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  onlineManager.setOnline(true);
  fetched.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("the page's event stream", () => {
  it("opens on the board the address names", async () => {
    const { source } = await openPage("/b/personal/");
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
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSource.opened).toHaveLength(2);
    expect(source().url).toBe("/b/k3f9x2ab/events");
    source().emit("ready");
    expect(settings()).toBe(true);
  });
});

describe("a board that was read before its stream opened", () => {
  const read = () => client.setQueryData(["board"], { projects: [], tasks: [] });
  const start = async () => {
    vi.useFakeTimers();
    fetched.mockImplementation(() => Promise.resolve(json({})));
    const { source } = await openPage("/b/k3f9x2ab/");
    const { isOffline } = await import("./connection");
    const fail = () => {
      source().close();
      source().emit("error");
    };
    return { source, isOffline, fail };
  };

  it("goes offline when the stream can't open, and reads everything again once it does", async () => {
    const { source, isOffline, fail } = await start();
    read();
    await vi.advanceTimersByTimeAsync(0);
    fail();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(isOffline()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isOffline()).toBe(true);

    const settings = cached(["settings"]);
    source().emit("ready", { revision: "r-1" });
    expect(isOffline()).toBe(false);
    expect(settings()).toBe(true);
    expect(client.getQueryState(["board"])?.isInvalidated).toBe(true);
  });

  it("gives a stream that failed before the board came its grace from then", async () => {
    const { isOffline, fail } = await start();
    fail();
    await vi.advanceTimersByTimeAsync(20_000);
    // No board yet: the page shows its own loading and error states.
    expect(isOffline()).toBe(false);
    read();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(isOffline()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isOffline()).toBe(true);
  });

  it("goes offline when the stream neither opens nor fails", async () => {
    const { isOffline } = await start();
    read();
    // The attempt is given up after 10 seconds, and the wait starts then.
    await vi.advanceTimersByTimeAsync(17_000);
    expect(isOffline()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(isOffline()).toBe(true);
  });
});

describe("a board that loses its stream", () => {
  const start = async () => {
    vi.useFakeTimers();
    fetched.mockImplementation(() => Promise.resolve(json({})));
    const { source } = await openPage("/b/k3f9x2ab/");
    const { isOffline } = await import("./connection");
    source().emit("ready");
    const fail = () => {
      source().close();
      source().emit("error");
    };
    /** Time passes on the clock while no timer runs, as in a page the phone froze. */
    const freeze = (ms: number) => vi.setSystemTime(Date.now() + ms);
    return { source, isOffline, fail, freeze, pass: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
  };

  it("doesn't go offline when it was cut off while hidden and reconnects once shown", async () => {
    const { source, isOffline, fail, pass } = await start();
    const movedTasks = cached(["movedTasks"]);
    setHidden(true);
    fail();
    for (let i = 0; i < 60; i++) {
      await pass(5_000);
      if (source().readyState !== FakeSource.CLOSED) fail();
    }
    expect(isOffline()).toBe(false);

    const before = FakeSource.opened.length;
    setHidden(false);
    expect(FakeSource.opened).toHaveLength(before + 1);
    await pass(7_000);
    expect(isOffline()).toBe(false);
    source().emit("ready");
    // Minutes away: also what no event covers.
    expect(movedTasks()).toBe(true);
    await pass(9_000);
    expect(isOffline()).toBe(false);
  });

  it("drops the wait that ran when it was hidden, and gives a whole one once shown", async () => {
    const { isOffline, fail, pass } = await start();
    fail();
    await pass(7_000);
    setHidden(true);
    await pass(60_000);
    setHidden(false);
    await pass(7_000);
    expect(isOffline()).toBe(false);
    await pass(1_500);
    expect(isOffline()).toBe(true);
  });

  it("opens a silent stream again when shown, though no error said it broke", async () => {
    const { source, isOffline, freeze } = await start();
    const movedTasks = cached(["movedTasks"]);
    setHidden(true);
    freeze(5 * 60_000);
    setHidden(false);
    expect(FakeSource.opened).toHaveLength(2);
    source().emit("ready");
    expect(isOffline()).toBe(false);
    expect(movedTasks()).toBe(true);
  });

  it("leaves a healthy stream alone when shown", async () => {
    const { source, pass } = await start();
    setHidden(true);
    await pass(25_000);
    source().emit("ping");
    await pass(20_000);
    setHidden(false);
    expect(FakeSource.opened).toHaveLength(1);
  });

  it("doesn't go offline for a short network drop, but does for a long one", async () => {
    const { source, isOffline, pass } = await start();
    const movedTasks = cached(["movedTasks"]);
    network.get("offline")!();
    await pass(5_000);
    network.get("online")!();
    source().emit("ready");
    await pass(9_000);
    expect(isOffline()).toBe(false);
    // A blink, after which only what events cover is read again.
    expect(movedTasks()).toBe(false);

    network.get("offline")!();
    expect(isOffline()).toBe(false);
    await pass(8_500);
    expect(isOffline()).toBe(true);
  });

  it("doesn't go offline when the browser has no network but the server still answers", async () => {
    const { source, isOffline, pass } = await start();
    network.get("offline")!();
    source().emit("ready");
    await pass(9_000);
    expect(isOffline()).toBe(false);
  });

  it("keeps an open task fresh from such a server, and loads one that wasn't opened before", async () => {
    const { source, pass } = await start();
    client.setDefaultOptions(queryDefaults);
    const read = vi.fn<() => Promise<string>>(async () => "detail");
    const open = (id: string) =>
      cleanups.push(new QueryObserver(client, { queryKey: ["task", id], queryFn: read }).subscribe(() => {}));
    open("t1");
    await pass(0);
    expect(read).toHaveBeenCalledTimes(1);

    onlineManager.setOnline(false);
    network.get("offline")!();
    source().emit("ready");
    await pass(0);
    expect(read).toHaveBeenCalledTimes(2);
    source().send({ type: "task.detail_changed", taskId: "t1" });
    await pass(0);
    expect(read).toHaveBeenCalledTimes(3);
    open("t2");
    await pass(0);
    expect(client.getQueryData(["task", "t2"])).toBe("detail");
  });

  it("gives the first attempt after being shown its whole time, though the old stream's silence was about to count", async () => {
    const { source, isOffline, pass } = await start();
    setHidden(true);
    await pass(58_000);
    setHidden(false);
    expect(FakeSource.opened).toHaveLength(2);
    await pass(2_500);
    expect(FakeSource.opened).toHaveLength(2);
    await pass(1_000);
    expect(FakeSource.opened).toHaveLength(3);
    source().emit("ready");
    await pass(9_000);
    expect(isOffline()).toBe(false);
  });

  it("has a second attempt in time when the first one after being shown hangs", async () => {
    const { source, isOffline, fail, pass } = await start();
    setHidden(true);
    fail();
    setHidden(false);
    const before = FakeSource.opened.length;
    await pass(4_500);
    expect(FakeSource.opened).toHaveLength(before + 1);
    source().emit("ready");
    await pass(9_000);
    expect(isOffline()).toBe(false);
  });

  it("gives up on a later attempt that gets no answer in 10 seconds", async () => {
    const { source, pass } = await start();
    network.get("online")!();
    // Three seconds each, while another still fits in the wait.
    await pass(6_500);
    expect(FakeSource.opened).toHaveLength(4);
    await pass(9_000);
    expect(FakeSource.opened).toHaveLength(4);
    await pass(1_000);
    expect(FakeSource.opened).toHaveLength(5);
    source().emit("ready");
    await pass(20_000);
    expect(FakeSource.opened).toHaveLength(5);
  });

  it("opens a dropped stream again by itself, without asking whether the board or the session is gone", async () => {
    const { source, isOffline, pass } = await start();
    const boards = cached(["boards"]);
    const dropped = source();
    await pass(2_500);
    fetched.mockClear();
    // Not closed: the browser would ask again by itself, 3 seconds later.
    dropped.readyState = FakeSource.CONNECTING;
    dropped.emit("error");
    expect(dropped.readyState).toBe(FakeSource.CLOSED);
    await pass(600);
    expect(FakeSource.opened).toHaveLength(2);
    expect(boards()).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
    source().emit("ready");
    expect(isOffline()).toBe(false);
    expect(boards()).toBe(true);
  });

  it("goes offline after 8 seconds when the server is gone, and then asks every 5 seconds", async () => {
    const { source, isOffline, pass } = await start();
    await pass(2_500);
    const startedAt = Date.now();
    const asked: number[] = [];
    FakeSource.network = (asking) => {
      asked.push(Date.now() - startedAt);
      setTimeout(() => asking.emit("error"), 0);
    };
    source().emit("error");
    await pass(7_900);
    expect(isOffline()).toBe(false);
    await pass(200);
    expect(isOffline()).toBe(true);
    await pass(15_000);
    expect(asked.map((at) => Math.round(at / 500) * 500)).toEqual([
      500, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 13_000, 18_000, 23_000,
    ]);

    FakeSource.network = null;
    await pass(5_000);
    source().emit("ready");
    expect(isOffline()).toBe(false);
  });

  it.each([3_000, 5_000, 6_500])("shows nothing of a server that refuses for %i ms", async (away) => {
    const { source, isOffline, pass } = await start();
    await pass(2_500);
    const back = Date.now() + away;
    FakeSource.network = (asking) => void setTimeout(() => asking.emit(Date.now() < back ? "error" : "ready"), 50);
    source().emit("error");
    for (let i = 0; i < 120; i++) {
      await pass(100);
      expect(isOffline()).toBe(false);
    }
    expect(source().readyState).toBe(FakeSource.OPEN);
  });

  it("asks a server that accepts streams and ends them at once every 2 seconds at most", async () => {
    const { source, pass } = await start();
    FakeSource.network = (asking) =>
      void setTimeout(() => {
        asking.emit("ready");
        asking.emit("error");
      }, 0);
    source().emit("error");
    await pass(60_000);
    expect(FakeSource.opened.length).toBeLessThan(35);

    // One that then stays open clears that: the next loss is retried at once.
    FakeSource.network = null;
    await pass(5_000);
    source().emit("ready");
    await pass(2_500);
    const before = FakeSource.opened.length;
    source().emit("error");
    await pass(600);
    expect(FakeSource.opened).toHaveLength(before + 1);
  });

  it("has one read of the board under way however often the stream drops, and ends with a new one", async () => {
    const { source, pass } = await start();
    let underWay = 0;
    let most = 0;
    const read = vi.fn<(context: { signal: AbortSignal }) => Promise<string>>(
      ({ signal }) =>
        new Promise((resolve, reject) => {
          most = Math.max(most, ++underWay);
          const landing = setTimeout(() => {
            underWay--;
            resolve("board");
          }, 4_000);
          signal.addEventListener("abort", () => {
            underWay--;
            clearTimeout(landing);
            reject(new Error("aborted"));
          });
        }),
    );
    client.setQueryData(["board"], "from before");
    const observer = new QueryObserver(client, { queryKey: ["board"], queryFn: read, staleTime: Infinity });
    cleanups.push(observer.subscribe(() => {}));
    for (let i = 0; i < 4; i++) {
      source().emit("error");
      await pass(600);
      source().emit("ready");
      await pass(2_100);
    }
    expect(read).toHaveBeenCalledTimes(4);
    expect(most).toBe(1);
    await pass(4_000);
    expect(client.getQueryData(["board"])).toBe("board");
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("stays offline through being hidden and shown, until the stream is back", async () => {
    const { source, isOffline, fail, pass } = await start();
    fail();
    await pass(8_500);
    expect(isOffline()).toBe(true);
    setHidden(true);
    await pass(60_000);
    setHidden(false);
    expect(isOffline()).toBe(true);
    source().emit("ready");
    expect(isOffline()).toBe(false);
  });
});

/**
 * A server that answers `CONNECT_MS` after it is asked, reached as Chromium does: when the computer's addresses change, an
 * open stream ends with an error and the browser asks again 3 seconds later. A request not yet answered hangs or fails.
 */
describe("a computer whose addresses keep changing", () => {
  const CONNECT_MS = 600;
  const start = async (unanswered: "hangs" | "fails") => {
    vi.useFakeTimers();
    fetched.mockImplementation(() => Promise.resolve(json({})));
    const { source } = await openPage("/b/k3f9x2ab/");
    const { isOffline, useConnection } = await import("./connection");
    source().emit("ready");
    let answers: ReturnType<typeof setTimeout> | undefined;
    let asked = false;
    const ask = (asking: FakeSource) => {
      clearTimeout(answers);
      asked = true;
      answers = setTimeout(() => {
        asked = false;
        if (asking.readyState === FakeSource.CONNECTING) asking.emit("ready");
      }, CONNECT_MS);
    };
    FakeSource.network = ask;
    const addressesChange = () => {
      clearTimeout(answers);
      const dropped = source();
      const fails = dropped.readyState === FakeSource.OPEN || (asked && unanswered === "fails");
      asked = false;
      if (!fails) return;
      dropped.readyState = FakeSource.CONNECTING;
      dropped.emit("error");
      if (dropped.readyState === FakeSource.CONNECTING) answers = setTimeout(() => ask(dropped), 3_000);
    };
    let wentOffline = false;
    cleanups.push(useConnection.subscribe(() => (wentOffline ||= isOffline())));
    return {
      source,
      addressesChange,
      wentOffline: () => wentOffline,
      pass: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    };
  };

  it("never goes offline while containers start every few seconds", async () => {
    const { source, addressesChange, wentOffline, pass } = await start("hangs");
    for (const gap of [3_100, 2_400, 2_000, 3_000, 2_200, 2_700, 2_500, 2_900]) {
      addressesChange();
      await pass(gap);
    }
    await pass(10_000);
    expect(wentOffline()).toBe(false);
    expect(source().readyState).toBe(FakeSource.OPEN);
  });

  // Two changes in a row can each cut off an attempt, and a rhythm that does it once does it again.
  it.each([2_000, 2_100, 2_150, 2_180, 2_300, 2_600, 3_000])(
    "never goes offline while the addresses change every %i ms and cut off attempts hang",
    async (gap) => {
      const { addressesChange, wentOffline, pass } = await start("hangs");
      for (let i = 0; i < 20; i++) {
        addressesChange();
        await pass(gap);
      }
      await pass(10_000);
      expect(wentOffline()).toBe(false);
    },
  );

  // As measured in Chromium with a container started and removed in turn: hardly a stream lasts 2 seconds.
  it("never goes offline while the addresses change every second and a half for a minute", async () => {
    const { source, addressesChange, wentOffline, pass } = await start("fails");
    for (let i = 0; i < 40; i++) {
      addressesChange();
      await pass(i % 2 ? 1_350 : 1_500);
    }
    await pass(10_000);
    expect(wentOffline()).toBe(false);
    expect(source().readyState).toBe(FakeSource.OPEN);
  });
});

describe("a hidden page", () => {
  const task = (id: string, title: string) => ({ id, projectId: "p", title, position: "a0" }) as TaskSummary;
  const upserted = (id: string, title: string): BoardEvent => ({ type: "task.upserted", task: task(id, title) });
  const notification = { id: "n1", kind: "review", title: "Review me", body: "", taskId: "a", createdAt: "" };
  const board = () => client.getQueryData<BoardSnapshot>(["board"])!;
  const fill = () =>
    client.setQueryData(["board"], {
      projects: [],
      tasks: [task("a", "one"), task("b", "two")],
      integrations: {},
      labelColors: {},
      sail: { paused: false, active: [] },
    });

  it("leaves the cache alone, and catches up as it is shown", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    source().emit("ready");
    fill();
    const before = board();
    const archived = cached(["archivedTasks"]);
    const detail = cached(["task", "a"]);

    setHidden(true);
    source().send(upserted("a", "changed"));
    source().send({ type: "task.detail_changed", taskId: "a" });
    source().send(upserted("a", "changed again"));
    source().send({ type: "task.deleted", taskId: "b" });
    expect(board()).toBe(before);
    expect(archived()).toBe(false);
    expect(detail()).toBe(false);

    setHidden(false);
    expect(board().tasks.map((t) => t.title)).toEqual(["changed again"]);
    expect(archived()).toBe(true);
    expect(detail()).toBe(true);
  });

  it("still shows pop-ups, and keeps the badge's count and the title's board right", async () => {
    const notify = vi.fn<(n: unknown) => void>();
    const { source } = await openPage("/b/k3f9x2ab/");
    Object.assign(window, { isSecureContext: true, desktopBridge: { notify } });
    source().emit("ready");
    client.setQueryData(["notifications"], { items: [], unread: 0 });
    const session = cached(["session"]);
    const boards = cached(["boards"]);
    const sail = cached(["sail"]);

    setHidden(true);
    source().send({ type: "notification.created", notification, unread: 3 } as unknown as BoardEvent);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ id: "n1", title: "Review me" }));
    expect(client.getQueryData(["notifications"])).toMatchObject({ unread: 3 });
    // Read in another window, or gone with its task: the count goes down.
    source().send({ type: "task.deleted", taskId: "a" });
    expect(client.getQueryState(["notifications"])?.isInvalidated).toBe(true);
    source().send({ type: "devices.changed" });
    expect(session()).toBe(true);
    source().send({ type: "boards.changed" });
    expect(boards()).toBe(true);
    expect(sail()).toBe(false);
    setHidden(false);
    expect(sail()).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("reads everything again when shown after the stream was lost", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    source().emit("ready");
    fill();
    const boardRead = () => client.getQueryState(["board"])?.isInvalidated;
    const notifications = cached(["notifications"]);

    setHidden(true);
    source().send(upserted("a", "from before"));
    source().emit("ready");
    expect(boardRead()).toBe(false);
    expect(notifications()).toBe(true);
    setHidden(false);
    expect(boardRead()).toBe(true);
    // What was held may be older than what the read now says.
    expect(board().tasks[0]!.title).toBe("one");
  });

  it("reads what no event covers again after a restored backup, also when the stream then blinked", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    source().emit("ready");
    const movedTasks = cached(["movedTasks"]);
    setHidden(true);
    source().emit("ready");
    setHidden(false);
    expect(movedTasks()).toBe(false);

    setHidden(true);
    source().send({ type: "board.reset" });
    source().emit("ready");
    expect(movedTasks()).toBe(false);
    setHidden(false);
    expect(movedTasks()).toBe(true);
  });

  it("has what it kept on the board before a clicked pop-up acts, though it still counts as hidden", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    const { caughtUp } = await import("./hiddenPage");
    source().emit("ready");
    fill();
    setHidden(true);
    source().send(upserted("c", "flagged meanwhile"));
    await caughtUp();
    expect(board().tasks.map((t) => t.id)).toContain("c");
    // What comes after is kept again, until the page is shown.
    source().send(upserted("a", "later"));
    expect(board().tasks.find((t) => t.id === "a")!.title).toBe("one");
    setHidden(false);
    expect(board().tasks.find((t) => t.id === "a")!.title).toBe("later");
  });

  it.each([
    ["before the page counts as shown", false],
    ["just after", true],
  ])("waits for the board's read after a lost stream when the click comes %s", async (_when, shownFirst) => {
    const { source } = await openPage("/b/k3f9x2ab/");
    const { caughtUp } = await import("./hiddenPage");
    source().emit("ready");
    fill();
    let land!: (board: BoardSnapshot) => void;
    const read = vi.fn<() => Promise<BoardSnapshot>>(() => new Promise((resolve) => (land = resolve)));
    const observer = new QueryObserver(client, { queryKey: ["board"], queryFn: read, staleTime: Infinity });
    cleanups.push(observer.subscribe(() => {}));

    setHidden(true);
    source().emit("ready");
    if (shownFirst) setHidden(false);
    let done = false;
    const waiting = caughtUp().then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(false);
    land({ ...board(), tasks: [task("c", "flagged in the gap")] });
    await waiting;
    expect(board().tasks.map((t) => t.id)).toEqual(["c"]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("goes on with the board as it is when the server doesn't answer", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    const { caughtUp } = await import("./hiddenPage");
    source().emit("ready");
    fill();
    vi.useFakeTimers();
    const queryFn = () => new Promise<BoardSnapshot>(() => {});
    cleanups.push(new QueryObserver(client, { queryKey: ["board"], queryFn, staleTime: Infinity }).subscribe(() => {}));
    setHidden(true);
    source().emit("ready");
    const waiting = caughtUp();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(waiting).resolves.toBeUndefined();
  });

  it("acts at once on an event something waits for", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    const { followWhileHidden } = await import("./hiddenPage");
    source().emit("ready");
    const fleet = cached(["fleet"]);
    setHidden(true);
    source().send({ type: "fleet.changed" });
    expect(fleet()).toBe(false);
    const stop = followWhileHidden("fleet.changed");
    source().send({ type: "fleet.changed" });
    await Promise.resolve();
    expect(fleet()).toBe(true);
    stop();
  });

  // #619: each card asked for its own pick, and each event of a machine cancelled them all and asked again.
  it("reads the picks of all cards with one request for an event of a machine, and at most two for a burst", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    const { plannedPicksQuery } = await import("./queries");
    vi.useFakeTimers();
    source().emit("ready");
    fetched.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return json({ picks: {} });
    });
    const asked = () =>
      fetched.mock.calls.filter(([url]) => typeof url === "string" && url.includes("machine-pick")).length;
    for (let card = 0; card < 60; card += 1) {
      cleanups.push(new QueryObserver(client, plannedPicksQuery).subscribe(() => {}));
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(asked()).toBe(1);
    fetched.mockClear();
    source().send({ type: "fleet.changed" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked()).toBe(1);
    fetched.mockClear();
    for (let event = 0; event < 50; event += 1) {
      source().send({ type: "fleet.changed" });
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked()).toBe(2);
  });

  it("reads what something waits for again when the stream was lost, as its event may have been missed", async () => {
    const { source } = await openPage("/b/k3f9x2ab/");
    const { followWhileHidden } = await import("./hiddenPage");
    source().emit("ready");
    const fleet = cached(["fleet"]);
    setHidden(true);
    source().emit("ready");
    expect(fleet()).toBe(false);
    const stop = followWhileHidden("fleet.changed");
    source().emit("ready");
    expect(fleet()).toBe(true);
    stop();
  });
});
