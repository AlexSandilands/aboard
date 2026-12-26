import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeJobs, createLoopMonitor, type LoopMonitor, requestLabel, track } from "./loopMonitor.ts";

describe("loop monitor", () => {
  let clock = 0;
  const warn = vi.fn<(line: string) => void>();
  const monitors: LoopMonitor[] = [];
  const monitor = () => {
    const m = createLoopMonitor({ log: { warn }, now: () => clock });
    monitors.push(m);
    return m;
  };
  /** One tick of the drift timer, which came `late` ms after it was due. */
  const tick = (late = 0) => {
    clock += 100 + late;
    vi.advanceTimersByTime(100);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    warn.mockClear();
  });
  afterEach(() => {
    // There is one monitor per process, so one a failed test left running would keep the next tests' from starting.
    for (const m of monitors.splice(0)) m.stop();
    vi.useRealTimers();
  });

  it("logs a stall with the jobs that ran during it, a synchronous one already finished included", () => {
    const m = monitor();
    m.start();
    tick(50);
    expect(warn).not.toHaveBeenCalled();
    track("usage sweep", () => {
      clock += 700;
    });
    tick();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/blocked for 700 ms while running: usage sweep/);
    m.stop();
  });

  it("says how long each job had, the longest first, an async one that ended by the tick included", async () => {
    const m = monitor();
    m.start();
    const job = (label: string, ms: number) =>
      track(label, async () => {
        await Promise.resolve();
        clock += ms;
      });
    const poll = track("a poll", () => new Promise<void>((resolve) => setTimeout(resolve, 1_000)));
    await job("Sail: review_prs", 40);
    await job("Sail: auto_archive", 600);
    await job("Sail: review_prs", 60);
    tick();
    expect(warn.mock.calls[0]![0]).toMatch(
      /while running: Sail: auto_archive \(600 ms\), Sail: review_prs \(100 ms\), a poll$/,
    );
    vi.advanceTimersByTime(1_000);
    await poll;
    m.stop();
  });

  it("logs at most one line a minute and counts the stalls in between into the next", () => {
    const m = monitor();
    m.start();
    tick(300);
    tick(400);
    tick(500);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/with no tracked job running$/);
    for (let i = 0; i < 600; i++) tick();
    tick(250);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]![0]).toMatch(/blocked for 250 ms .*; 2 more stalls since the last line/);
    m.stop();
  });

  it("runs one monitor per process, so the runner in Cortex's process doesn't log each stall twice", () => {
    const board = monitor();
    const runner = monitor();
    board.start();
    runner.start();
    tick(500);
    expect(warn).toHaveBeenCalledTimes(1);
    board.stop();
    runner.stop();
  });

  it("hands over to another that was started when the one that runs stops", () => {
    const [first, second, third] = [monitor(), monitor(), monitor()];
    first.start();
    second.start();
    third.start();
    second.stop();
    first.stop();
    tick(500);
    expect(warn).toHaveBeenCalledTimes(1);
    third.stop();
    tick(500);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("keeps an async job running until it settles, and forgets it then, even when it fails", async () => {
    let finish!: () => void;
    const job = track("GET /api/tasks/:id", () => new Promise<void>((resolve) => (finish = resolve)));
    expect(activeJobs()).toContain("GET /api/tasks/:id");
    finish();
    await job;
    expect(activeJobs()).not.toContain("GET /api/tasks/:id");
    await expect(track("poll", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(() =>
      track("sync", () => {
        throw new Error("bad");
      }),
    ).toThrow("bad");
    expect(activeJobs()).toEqual([]);
  });
});

describe("requestLabel", () => {
  it("names the route with its ids folded, and leaves out the event stream and the web app", () => {
    expect(requestLabel("GET", "/api/tasks/abe7fa97-ab4d-423c-b62d-ac6c8fc5d446/plan")).toBe("GET /api/tasks/:id/plan");
    expect(requestLabel("PATCH", "/api/tasks/42")).toBe("PATCH /api/tasks/:id");
    expect(requestLabel("GET", "/api/tasks/E7")).toBe("GET /api/tasks/:id");
    expect(requestLabel("POST", "/mcp")).toBe("POST /mcp");
    expect(requestLabel("GET", "/events")).toBeNull();
    expect(requestLabel("GET", "/assets/index.js")).toBeNull();
  });
});
