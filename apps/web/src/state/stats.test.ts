import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadStats, statsPollMs } from "./queries";
import { queryKeys } from "./queryKeys";

afterEach(() => vi.unstubAllGlobals());

describe("reading Stats", () => {
  it("asks once as the page opens, under the key the page reads", async () => {
    const fetched = vi.fn<(url: string) => Promise<Response>>(async () =>
      Response.json({ weeks: 12, readingMachines: false }),
    );
    vi.stubGlobal("fetch", fetched);
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {} });
    const client = new QueryClient();
    loadStats(client, 12, ["p1", "p2"]);
    loadStats(client, 12, ["p1", "p2"]);
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.stats(12, ["p1", "p2"]))).toBeDefined());
    // The answer came before the page was drawn: it is still used.
    loadStats(client, 12, ["p1", "p2"]);
    // The first request of a page asks which board it is on too.
    const asked = fetched.mock.calls.map(([url]) => url).filter((url) => url.startsWith("/api/stats"));
    expect(asked).toEqual(["/api/stats?weeks=12&projectIds=p1%2Cp2"]);
  });

  it("asks again by itself only while machines are being read", () => {
    expect(statsPollMs({ readingMachines: true })).toBeGreaterThan(0);
    expect(statsPollMs({ readingMachines: false })).toBe(false);
    expect(statsPollMs(undefined)).toBe(false);
  });
});
