import type { BoardEvent, BoardSnapshot } from "@repo/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  EVENT_REFETCHES,
  RECONNECT_REFETCHES,
  boardAfterEvent,
  refetchAfterStreamClosed,
  rereadMissedBoard,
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

describe("boardAfterEvent", () => {
  const event = { type: "notifications.changed" } as BoardEvent;

  // code-web-astra F10: an event before the first snapshot was dropped and never replayed.
  it("asks for the board again when an event comes before the first snapshot", () => {
    expect(boardAfterEvent(undefined, event)).toEqual({ board: undefined, missed: true });
  });

  it("applies the event once there is a snapshot", () => {
    const board = { projects: [], tasks: [] } as unknown as BoardSnapshot;
    expect(boardAfterEvent(board, event).missed).toBe(false);
  });
});

describe("rereadMissedBoard", () => {
  // code-web-astra R2: invalidating a query with no data yet joins the read in flight instead of starting a new one,
  // so the stale first snapshot landed and the event was lost.
  it("drops the first read in flight and reads the board again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const reads: Array<(value: string) => void> = [];
    const observer = new QueryObserver<string>(client, {
      queryKey: queryKeys.board,
      queryFn: () => new Promise<string>((resolve) => reads.push(resolve)),
    });
    const unsubscribe = observer.subscribe(() => {});
    expect(reads).toHaveLength(1);

    await rereadMissedBoard(client);
    expect(reads).toHaveLength(2);
    reads[0]!("before the event");
    reads[1]!("after the event");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryData(queryKeys.board)).toBe("after the event");
    unsubscribe();
    client.clear();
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
