import type { BoardEvent, SailActiveRun, SailStatus } from "@repo/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EVENT_REFETCHES,
  RECONNECT_REFETCHES,
  followBoardReads,
  followDeviceReads,
  gatherReads,
  refetchAfterStreamClosed,
  refetchesOf,
} from "./liveSync.logic";
import { queryKeys } from "./queryKeys";

const covered = (key: ReadonlyArray<unknown>) =>
  RECONNECT_REFETCHES.some((prefix) => prefix.length <= key.length && prefix.every((part, i) => part === key[i]));

describe("RECONNECT_REFETCHES", () => {
  // code-web-astra F5: a stream drop shorter than the grace period left Fleet (and Share session history) stale.
  it("refetches the machines and their reports after any reconnect", () => {
    expect(covered(queryKeys.fleet)).toBe(true);
    expect(covered(queryKeys.machineProviders)).toBe(true);
    expect(covered(queryKeys.machinePick("t1"))).toBe(true);
    expect(covered([...queryKeys.fleet, "skills"])).toBe(true);
  });

  it("covers every query an event refetches, so a missed event is caught up", () => {
    for (const keys of Object.values(EVENT_REFETCHES)) for (const key of keys) expect(covered(key)).toBe(true);
  });

  it("reads each provider's board access again, which Settings' dots go by, on whatever can change it", async () => {
    const boardAccess = [...queryKeys.fleet, "board-access"];
    for (const type of ["machineProviders.changed", "providers.changed", "fleet.changed"]) {
      const queryClient = new QueryClient();
      queryClient.setQueryData(boardAccess, []);
      for (const queryKey of refetchesOf({ type } as BoardEvent, null))
        await queryClient.invalidateQueries({ queryKey });
      expect([type, queryClient.getQueryState(boardAccess)?.isInvalidated]).toEqual([type, true]);
    }
  });

  it("reads an open automation's request again when another board is renamed or archived", async () => {
    const queryClient = new QueryClient();
    const request = [...queryKeys.customAutomations, "a1", "request"];
    queryClient.setQueryData(request, { version: "Personal" });
    for (const queryKey of EVENT_REFETCHES["boards.changed"]!) await queryClient.invalidateQueries({ queryKey });
    expect(queryClient.getQueryState(request)?.isInvalidated).toBe(true);
  });

  it("reads Stats again, whatever its period and projects, when the machines have answered", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.stats(12, ["p1"]), {});
    for (const queryKey of EVENT_REFETCHES["stats.changed"]!) await queryClient.invalidateQueries({ queryKey });
    expect(queryClient.getQueryState(queryKeys.stats(12, ["p1"]))?.isInvalidated).toBe(true);
  });

  it("reads who can manage Cortex again when a device is allowed, asks or signs out", () => {
    const read = EVENT_REFETCHES["devices.changed"]!.map((key) => JSON.stringify(key));
    for (const key of [queryKeys.session, [...queryKeys.fleet, "devices"], queryKeys.boards]) {
      expect(read).toContain(JSON.stringify(key));
      expect(covered(key)).toBe(true);
    }
  });

  it("covers the board, every task's detail and the boards list", () => {
    expect(covered(queryKeys.board)).toBe(true);
    expect(covered(queryKeys.task("t1"))).toBe(true);
    expect(covered(queryKeys.boards)).toBe(true);
  });

  it("names each key once", () => {
    const strings = RECONNECT_REFETCHES.map((key) => JSON.stringify(key));
    expect(new Set(strings).size).toBe(strings.length);
  });
});

describe("what is set up", () => {
  const reads = (event: unknown) => refetchesOf(event as BoardEvent, null).includes(queryKeys.setup);

  it("is read again when a machine says what it has, an agent, a project or a switch changes", () => {
    for (const type of ["machineProviders.changed", "providers.changed", "project.upserted", "devices.changed"]) {
      expect(reads({ type })).toBe(true);
    }
    expect(reads({ type: "sail.changed", sail: { paused: false, active: [] } })).toBe(true);
    expect(reads({ type: "fleet.changed" })).toBe(true);
  });

  it("isn't for a task, or a machine that was only heard from", () => {
    expect(reads({ type: "task.upserted" })).toBe(false);
    expect(reads({ type: "fleet.changed", onlyShown: true })).toBe(false);
  });
});

describe("gatherReads", () => {
  /** A query with this many observers, as many cards have, whose reads the test answers. */
  function cards(client: QueryClient, queryKey: readonly unknown[], count: number) {
    const answers: Array<() => void> = [];
    const queryFn = vi.fn<() => Promise<number>>(
      () => new Promise<number>((resolve) => answers.push(() => resolve(answers.length))),
    );
    const stops = Array.from({ length: count }, () =>
      new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity }).subscribe(() => {}),
    );
    const answer = async () => {
      answers.at(-1)!();
      await vi.advanceTimersByTimeAsync(0);
    };
    return { queryFn, answer, stop: () => stops.forEach((stop) => stop()) };
  }
  const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("reads once for an event, and once more for all that came during that read, cancelling none", async () => {
    const page = client();
    const { queryFn, answer, stop } = cards(page, queryKeys.plannedPicks, 40);
    await answer();
    queryFn.mockClear();
    const gather = gatherReads(page);
    gather([queryKeys.machinePickAll]);
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i += 1) {
      gather([queryKeys.machinePickAll]);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(queryFn).toHaveBeenCalledTimes(1);
    await answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();
    page.clear();
  });

  it("reads once for all that is asked for in the same moment", async () => {
    const page = client();
    const { queryFn, answer, stop } = cards(page, queryKeys.plannedPicks, 2);
    await answer();
    queryFn.mockClear();
    const gather = gatherReads(page);
    for (let i = 0; i < 10; i += 1) gather([queryKeys.plannedPicks]);
    await vi.advanceTimersByTimeAsync(0);
    await answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
    stop();
    page.clear();
  });

  it("reads again what was already being read when the event came, once that read is in", async () => {
    const page = client();
    const { queryFn, answer, stop } = cards(page, queryKeys.fleet, 1);
    expect(queryFn).toHaveBeenCalledTimes(1);
    gatherReads(page)([queryKeys.fleet]);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await answer();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();
    page.clear();
  });

  it("reads each query at its own pace, whatever another one waits for", async () => {
    const page = client();
    // What each machine's providers can do is asked of the machines, one of which doesn't answer.
    const slow = cards(page, [...queryKeys.machineProviders, "providers"], 1);
    const fast = cards(page, queryKeys.fleet, 1);
    await slow.answer();
    await fast.answer();
    slow.queryFn.mockClear();
    fast.queryFn.mockClear();
    const gather = gatherReads(page);
    const event = [queryKeys.fleet, queryKeys.machineProviders];
    gather(event);
    await vi.advanceTimersByTimeAsync(0);
    await fast.answer();
    await vi.advanceTimersByTimeAsync(100);
    gather(event);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fast.queryFn).toHaveBeenCalledTimes(2);
    expect(slow.queryFn).toHaveBeenCalledTimes(1);
    await slow.answer();
    await fast.answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fast.queryFn).toHaveBeenCalledTimes(2);
    expect(slow.queryFn).toHaveBeenCalledTimes(2);
    slow.stop();
    fast.stop();
    page.clear();
  });

  it("reads a query once that two of the keys name", async () => {
    const page = client();
    const { queryFn, answer, stop } = cards(page, queryKeys.plannedPicks, 1);
    await answer();
    queryFn.mockClear();
    const gather = gatherReads(page);
    gather([queryKeys.machinePickAll]);
    await vi.advanceTimersByTimeAsync(0);
    await answer();
    gather([queryKeys.plannedPicks]);
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await answer();
    stop();
    page.clear();
  });

  it("goes on when a read never ends", async () => {
    const page = client();
    const stuck = cards(page, queryKeys.fleet, 1);
    const gather = gatherReads(page);
    gather([queryKeys.fleet]);
    const { queryFn, answer, stop } = cards(page, queryKeys.setup, 1);
    await answer();
    queryFn.mockClear();
    gather([queryKeys.setup]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
    stop();
    stuck.stop();
    page.clear();
  });
});

describe("followBoardReads", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const taskEvent = (title: string) => ({ type: "task.upserted", task: { id: "t1", title } }) as unknown as BoardEvent;
  const quietEvent = { type: "notifications.changed" } as BoardEvent;

  /** A board query with an observer, as the page has, whose reads the test answers one by one. */
  function board(initial?: string, earlyRevision?: () => string | null) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    if (initial !== undefined) client.setQueryData(queryKeys.board, initial);
    const reads: Array<(value: string) => void> = [];
    const observer = new QueryObserver<string>(client, {
      queryKey: queryKeys.board,
      queryFn: () => new Promise<string>((resolve) => reads.push(resolve)),
    });
    const unsubscribe = observer.subscribe(() => {});
    const follow = followBoardReads(client, earlyRevision);
    const done = () => {
      follow.stop();
      unsubscribe();
      client.clear();
    };
    return { client, reads, follow, done };
  }

  // code-web-astra r2 R2: cancelling the first read for each event starved it under steady traffic.
  it("lets the first read finish under steady traffic, then reads once more", async () => {
    const { client, reads, follow, done } = board();
    expect(reads).toHaveLength(1);
    for (let i = 0; i < 14; i++) {
      follow.heard(i % 2 ? quietEvent : taskEvent(`edit ${i}`));
      await settle();
    }
    expect(reads).toHaveLength(1);
    reads[0]!("read before the edits");
    await settle();
    expect(client.getQueryData(queryKeys.board)).toBe("read before the edits");
    expect(reads).toHaveLength(2);
    reads[1]!("read after the edits");
    await settle();
    expect(client.getQueryData(queryKeys.board)).toBe("read after the edits");
    expect(reads).toHaveLength(2);
    done();
  });

  it("reads nothing again for an event that doesn't change the board", async () => {
    const { reads, follow, done } = board();
    follow.heard(quietEvent);
    reads[0]!("first");
    await settle();
    expect(reads).toHaveLength(1);
    done();
  });

  // code-web-astra r3 R1: a reset, or a reconnect, during the first read only invalidated it, which joins the read in
  // flight: the snapshot from before the move landed as fresh, with no read after it.
  it.each([
    ["a reset", (follow: ReturnType<typeof followBoardReads>) => follow.heard({ type: "board.reset" })],
    ["a reconnect", (follow: ReturnType<typeof followBoardReads>) => follow.resync()],
  ])("reads once more after %s during the first read", async (_, happen) => {
    const { client, reads, follow, done } = board();
    happen(follow);
    void client.invalidateQueries({ queryKey: queryKeys.board });
    await settle();
    expect(reads).toHaveLength(1);
    reads[0]!("before the move");
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!("after the move");
    await settle();
    expect(client.getQueryData(queryKeys.board)).toBe("after the move");
    expect(reads).toHaveLength(2);
    done();
  });

  // The page asks for the board before its script runs, so the stream can open seconds after it was answered.
  it.each([
    ["the stream opens first", true],
    ["the board lands first", false],
  ])("reads an early board once more when it changed before the stream opened: %s", async (_, streamFirst) => {
    let early: string | null = null;
    const { client, reads, follow, done } = board(undefined, () => early);
    const land = async () => {
      early = "a-1";
      reads[0]!("before the change");
      await settle();
    };
    if (streamFirst) follow.connected("a-2");
    await land();
    if (!streamFirst) follow.connected("a-2");
    await settle();
    expect(client.getQueryData(queryKeys.board)).toBe("before the change");
    expect(reads).toHaveLength(2);
    reads[1]!("after the change");
    await settle();
    expect(client.getQueryData(queryKeys.board)).toBe("after the change");
    expect(reads).toHaveLength(2);
    done();
  });

  it("reads an early board once when nothing changed since, or when it wasn't early", async () => {
    for (const early of ["a-2", null]) {
      const { reads, follow, done } = board(undefined, () => early);
      reads[0]!("the board");
      await settle();
      follow.connected("a-2");
      await settle();
      expect(reads).toHaveLength(1);
      done();
    }
  });

  it("doesn't add a read for a reconnect once the board is loaded: its own read is new", async () => {
    const { client, reads, follow, done } = board("loaded");
    follow.resync();
    void client.invalidateQueries({ queryKey: queryKeys.board });
    await settle();
    reads[0]!("after");
    await settle();
    expect(reads).toHaveLength(1);
    done();
  });

  // code-web-astra r2 R2: a reconnect's read, answered after a newer event, put the old title back for good.
  it("reads again when a reconnect's read lands after a newer event", async () => {
    const { client, reads, follow, done } = board("loaded");
    expect(reads).toHaveLength(0);
    void client.invalidateQueries({ queryKey: queryKeys.board });
    await settle();
    expect(reads).toHaveLength(1);
    client.setQueryData(queryKeys.board, "new title");
    follow.heard(taskEvent("new title"));
    reads[0]!("old title");
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!("new title");
    await settle();
    expect(client.getQueryData(queryKeys.board)).toBe("new title");
    done();
  });
});

describe("followDeviceReads", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  type Session = { canManage: boolean };

  /** The session with an observer, as the page has, whose reads the test answers one by one. */
  function session(initial?: Session) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    if (initial) client.setQueryData(queryKeys.session, initial);
    const reads: Array<{ land: (value: Session) => void; fail: (error: Error) => void }> = [];
    const observer = new QueryObserver<Session>(client, {
      queryKey: queryKeys.session,
      queryFn: () => new Promise<Session>((land, fail) => reads.push({ land, fail })),
    });
    const unsubscribe = observer.subscribe(() => {});
    const follow = followDeviceReads(client);
    /** As useBoardEvents does for the event. */
    const changed = async () => {
      follow.missed();
      for (const queryKey of EVENT_REFETCHES["devices.changed"]!) void client.invalidateQueries({ queryKey });
      await settle();
    };
    const canManage = () => client.getQueryData<Session>(queryKeys.session)?.canManage;
    const done = () => {
      follow.stop();
      unsubscribe();
      client.clear();
    };
    return { reads, follow, changed, canManage, done };
  }

  it.each([
    ["allowed", false, true],
    ["no longer allowed", true, false],
  ])("ends with what is so now when the device is %s during the first read", async (_, before, after) => {
    const { reads, changed, canManage, done } = session();
    await changed();
    await changed();
    expect(reads).toHaveLength(1);
    reads[0]!.land({ canManage: before });
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!.land({ canManage: after });
    await settle();
    expect(canManage()).toBe(after);
    expect(reads).toHaveLength(2);
    done();
  });

  it("adds no read when nothing changed, nor to the one a change starts once it is loaded", async () => {
    const first = session();
    first.reads[0]!.land({ canManage: true });
    await settle();
    expect(first.reads).toHaveLength(1);
    await first.changed();
    first.reads[1]!.land({ canManage: false });
    await settle();
    expect(first.canManage()).toBe(false);
    expect(first.reads).toHaveLength(2);
    first.done();
  });

  // Between the first read and the first connection no event reaches the page, and none is sent again.
  it.each([
    ["allowed", false, true],
    ["no longer allowed", true, false],
  ])("reads again once first connected, as the device may be %s since the read", async (_, before, after) => {
    const { reads, follow, canManage, done } = session();
    reads[0]!.land({ canManage: before });
    await settle();
    expect(canManage()).toBe(before);
    follow.connected();
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!.land({ canManage: after });
    await settle();
    expect(canManage()).toBe(after);
    expect(reads).toHaveLength(2);
    done();
  });

  it("reads once more after a first read that was under way when it connected", async () => {
    const { reads, follow, canManage, done } = session();
    follow.connected();
    await settle();
    expect(reads).toHaveLength(1);
    reads[0]!.land({ canManage: true });
    await settle();
    reads[1]!.land({ canManage: false });
    await settle();
    expect(canManage()).toBe(false);
    expect(reads).toHaveLength(2);
    done();
  });

  it("leaves a first read that failed to Try again", async () => {
    const { reads, changed, done } = session();
    await changed();
    reads[0]!.fail(new Error("no server"));
    await settle();
    expect(reads).toHaveLength(1);
    done();
  });
});

describe("refetchAfterStreamClosed", () => {
  // code-web-gemini R7: a board deleted or archived under an open page shows only in the boards list.
  it("reads the boards list again", async () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.boards, "before");
    await refetchAfterStreamClosed(client);
    expect(client.getQueryState(queryKeys.boards)?.isInvalidated).toBe(true);
    client.clear();
  });
});

describe("refetchesOf a Sail event", () => {
  const run = (id: string, rest: Partial<SailActiveRun> = {}) =>
    ({ id, automation: "review-prs", taskId: "t", status: "running", epicId: null, ...rest }) as SailActiveRun;
  const sail = (...active: SailActiveRun[]): SailStatus => ({ paused: false, active });
  const keys = (before: SailStatus | null, after: SailStatus) =>
    refetchesOf({ type: "sail.changed", sail: after }, before).map((key) => key[0]);

  it("leaves the switches and custom automations alone when only the runs changed", () => {
    const started = keys(sail(), sail(run("a")));
    expect(started).toEqual(["sailRuns", "sailOrchestrate", "sail", "recurring", "task", "notStarting"]);
    expect(keys(sail(run("a"), run("b")), sail(run("b")))).toEqual(started);
    expect(keys(sail(run("a", { status: "queued" })), sail(run("a")))).toEqual(started);
  });

  it("reads everything of Sail for a changed switch, a pause, and events that were held back", () => {
    const all = EVENT_REFETCHES["sail.changed"]!.map((key) => key[0]);
    expect(keys(sail(run("a")), sail(run("a")))).toEqual(all);
    expect(keys(sail(run("a")), { paused: true, active: [] })).toEqual(all);
    expect(keys(null, sail(run("a")))).toEqual(all);
    // The run's task joined an epic, which sent no Sail event: this one is about something else.
    expect(keys(sail(run("a")), sail(run("a", { epicId: "e" })))).toEqual(all);
  });
});
