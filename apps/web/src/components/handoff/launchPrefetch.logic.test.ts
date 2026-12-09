import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  delayedTrigger,
  HOVER_PREFETCH_DELAY_MS,
  keepQueriesWarm,
  offeredLaunchDialogs,
  PANEL_PREFETCH_DELAY_MS,
} from "./launchPrefetch.logic";

describe("offeredLaunchDialogs", () => {
  it("offers the board's T3 dialog when the task can start a thread, and a session's when a CLI can", () => {
    expect(offeredLaunchDialogs({ canStartT3: true, heldT3: null, sessionClis: ["claude-code"] })).toEqual({
      t3: true,
      session: true,
    });
    expect(offeredLaunchDialogs({ canStartT3: false, heldT3: null, sessionClis: [] })).toEqual({
      t3: false,
      session: false,
    });
  });

  it("goes by the holding machine's T3 Code for a held task, whatever the board's", () => {
    expect(offeredLaunchDialogs({ canStartT3: true, heldT3: { enabled: false }, sessionClis: [] }).t3).toBe(false);
    expect(offeredLaunchDialogs({ canStartT3: false, heldT3: { enabled: true }, sessionClis: [] }).t3).toBe(true);
  });
});

describe("keepQueriesWarm", () => {
  let client: QueryClient;
  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient();
  });
  afterEach(() => {
    client.clear();
    vi.useRealTimers();
  });

  const query = (taskId: string, fetch: () => void) => ({
    queryKey: ["options", taskId],
    queryFn: async () => {
      fetch();
      return { taskId };
    },
    staleTime: 60_000,
    gcTime: 30_000,
    refetchOnWindowFocus: false,
  });

  it("asks for nothing before the delay, so clicking through tasks fires nothing", async () => {
    const fetch = vi.fn<() => void>();
    const stop = keepQueriesWarm(client, [query("a", fetch)], PANEL_PREFETCH_DELAY_MS);
    await vi.advanceTimersByTimeAsync(PANEL_PREFETCH_DELAY_MS - 1);
    stop();
    await vi.advanceTimersByTimeAsync(PANEL_PREFETCH_DELAY_MS);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks once per task and keeps the answer while the panel stays open", async () => {
    const fetch = vi.fn<() => void>();
    const stop = keepQueriesWarm(client, [query("a", fetch)], PANEL_PREFETCH_DELAY_MS);
    await vi.advanceTimersByTimeAsync(PANEL_PREFETCH_DELAY_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    // Well past the cache time of a prefetch nobody opened: the panel still holds it, and asks nothing more.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(["options", "a"])).toEqual({ taskId: "a" });
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.getQueryData(["options", "a"])).toBeUndefined();
  });

  it("asks nothing when no dialog is offered", async () => {
    keepQueriesWarm(client, [], PANEL_PREFETCH_DELAY_MS);
    await vi.advanceTimersByTimeAsync(PANEL_PREFETCH_DELAY_MS);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  it("a hover after the panel loaded the options doesn't ask again within the stale time", async () => {
    const fetch = vi.fn<() => void>();
    const stop = keepQueriesWarm(client, [query("a", fetch)], PANEL_PREFETCH_DELAY_MS);
    await vi.advanceTimersByTimeAsync(PANEL_PREFETCH_DELAY_MS);
    await client.prefetchQuery({ ...query("a", fetch), staleTime: 15_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("delayedTrigger", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fires only once the hover has rested for the delay", () => {
    const fire = vi.fn<() => void>();
    const trigger = delayedTrigger(HOVER_PREFETCH_DELAY_MS);
    trigger.arm(fire);
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS - 1);
    trigger.disarm();
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS);
    expect(fire).not.toHaveBeenCalled();
    trigger.arm(fire);
    trigger.arm(fire);
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS);
    expect(fire).toHaveBeenCalledTimes(1);
  });
});
