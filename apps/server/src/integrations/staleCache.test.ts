import { describe, expect, it, vi } from "vitest";
import { createSharedCache } from "./staleCache.ts";

describe("a cache several boards share", () => {
  const shared = () => {
    let now = 0;
    const cache = createSharedCache<string>(() => ({ ttlMs: 1000, now: () => now }));
    return { cache, later: (ms: number) => (now += ms) };
  };

  it("answers boards that ask alike with one check, and the others with their own", async () => {
    const { cache } = shared();
    const run = vi.fn<() => Promise<string>>(async () => "claude 2");
    const other = vi.fn<() => Promise<string>>(async () => "claude 1");
    expect(await Promise.all([cache.read("a", "k", "stale", run), cache.read("a", "k", "stale", run)])).toEqual([
      "claude 2",
      "claude 2",
    ]);
    expect(await cache.read("b", "k", "stale", other)).toBe("claude 1");
    // Another board's settings push nobody's answer out.
    expect(await cache.read("a", "k", "stale", run)).toBe("claude 2");
    expect(run).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("tells every board of a new answer, until it closes", async () => {
    const { cache, later } = shared();
    const [stays, leaves] = [vi.fn<() => void>(), vi.fn<() => void>()];
    cache.onChange(stays);
    const close = cache.onChange(leaves);
    await cache.read("a", "k", "stale", async () => "old");
    later(2000);
    expect(await cache.read("a", "k", "stale", async () => "new")).toBe("old");
    await vi.waitFor(() => expect(stays).toHaveBeenCalledTimes(1));
    expect(leaves).toHaveBeenCalledTimes(1);
    close();
    later(2000);
    await cache.read("a", "k", "stale", async () => "newer");
    await vi.waitFor(() => expect(stays).toHaveBeenCalledTimes(2));
    expect(leaves).toHaveBeenCalledTimes(1);
  });
});
