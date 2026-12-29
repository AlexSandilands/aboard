import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { loadStats, statsPollMs } from "./queries";
import { queryKeys } from "./queryKeys";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

describe("reading Stats", () => {
  it("asks once as the page opens, under the key the page reads", async () => {
    api.mockResolvedValue({ weeks: 12, readingMachines: false });
    const client = new QueryClient();
    loadStats(client, 12, ["p1", "p2"]);
    loadStats(client, 12, ["p1", "p2"]);
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.stats(12, ["p1", "p2"]))).toBeDefined());
    // The answer came before the page was drawn: it is still used.
    loadStats(client, 12, ["p1", "p2"]);
    expect(api.mock.calls.map(([path]) => path)).toEqual(["/api/stats?weeks=12&projectIds=p1%2Cp2"]);
  });

  it("asks again by itself only while machines are being read", () => {
    expect(statsPollMs({ readingMachines: true })).toBeGreaterThan(0);
    expect(statsPollMs({ readingMachines: false })).toBe(false);
    expect(statsPollMs(undefined)).toBe(false);
  });
});
