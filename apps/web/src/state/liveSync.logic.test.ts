import type { BoardEvent } from "@repo/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EVENT_REFETCHES, RECONNECT_REFETCHES, followBoardReads, gatherReads } from "./liveSync.logic";
import { queryKeys } from "./queryKeys";

const covered = (key: ReadonlyArray<unknown>) =>
  RECONNECT_REFETCHES.some((prefix) => prefix.length <= key.length && prefix.every((part, i) => part === key[i]));

describe("RECONNECT_REFETCHES", () => {
  it("covers every query an event refetches, so a missed event is caught up", () => {
    for (const keys of Object.values(EVENT_REFETCHES)) for (const key of keys) expect(covered(key)).toBe(true);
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
