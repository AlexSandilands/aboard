import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopStartTimes } from "@repo/contracts";

const reports = vi.fn<(times: DesktopStartTimes) => void>();
let frames: Array<() => void> = [];

/** A page that has just loaded, and `reportStart` as it is before its first call. */
async function page(hidden: boolean): Promise<() => void> {
  vi.resetModules();
  vi.stubGlobal("window", { desktopBridge: { reportStart: reports } });
  vi.stubGlobal("document", { hidden, querySelector: () => null });
  vi.stubGlobal("requestAnimationFrame", (frame: () => void) => frames.push(frame));
  vi.stubGlobal("performance", {
    timeOrigin: 1_000_000,
    now: () => 700,
    getEntriesByType: (type: string) =>
      type === "navigation"
        ? [{ domContentLoadedEventEnd: 300 }]
        : [
            { name: "http://127.0.0.1/b/aaaaaaaa/api/board", responseEnd: 200 },
            { name: "http://127.0.0.1/b/aaaaaaaa/api/boards", responseEnd: 400 },
          ],
  });
  return (await import("./startReport")).reportStart;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  frames = [];
  reports.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reports each stage once, after the frame with the first cards", async () => {
  const reportStart = await page(false);
  reportStart();
  reportStart();
  expect(frames).toHaveLength(1);
  frames[0]!();
  vi.runAllTimers();
  expect(reports.mock.calls).toEqual([[{ page: 1_000_300, boards: 1_000_400, tasks: 1_000_200, cards: 1_000_700 }]]);
});

it("reports without the cards when no frame comes, as in a window hidden meanwhile", async () => {
  (await page(false))();
  vi.runAllTimers();
  expect(reports.mock.calls).toEqual([[expect.objectContaining({ tasks: 1_000_200, cards: null })]]);
});

it("doesn't wait for a frame on a hidden page", async () => {
  (await page(true))();
  vi.runAllTimers();
  expect(frames).toHaveLength(0);
  expect(reports.mock.calls).toEqual([[expect.objectContaining({ cards: 1_000_700 })]]);
});
