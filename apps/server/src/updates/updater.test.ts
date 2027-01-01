import type { CortexBusy, CortexUpdateOutcome } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CortexUpdateHere } from "../server.ts";
import type { DiskRoom } from "./copy.ts";
import type { KeptOutcome } from "./mark.ts";
import { createCortexUpdater } from "./updater.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const OLD = "1.0.0";
const NEW = "1.1.0";
const GB = 1024 ** 3;

/** An updater whose service, disk and work are the test's to set. */
function updater(kept: KeptOutcome | null = null) {
  const state = {
    running: [] as string[],
    short: [] as DiskRoom[],
    refusal: null as CortexBusy | null,
    kept,
    held: [] as boolean[],
    told: [] as CortexUpdateOutcome[],
    /** Whether the owner can be notified, and whether that can be written down. */
    reachable: true,
    writable: true,
    /** What the download asked to be ended by. */
    signal: null as AbortSignal | null,
  };
  let downloaded = { resolve() {}, reject(_error: Error) {} };
  const apply = vi.fn<(version: string) => Promise<void>>(() => Promise.resolve());
  const here = {
    install: {
      nameOf: (version: string) => `server-${version}`,
      fetch: (_version: string, signal: AbortSignal) => {
        state.signal = signal;
        return new Promise<void>((resolve, reject) => (downloaded = { resolve, reject }));
      },
    },
    shortOfRoom: () => state.short,
    outcome: () => state.kept,
    told: () => {
      if (!state.writable) throw new Error("ENOSPC");
      state.kept = { ...state.kept!, told: true };
    },
    keep: (outcome: KeptOutcome) => {
      if (!state.writable) throw new Error("ENOSPC");
      state.kept = outcome;
    },
    apply,
  } satisfies Partial<Record<keyof CortexUpdateHere, unknown>> as unknown as CortexUpdateHere;
  const made = createCortexUpdater({
    here,
    hold: (on) => state.held.push(on),
    running: () => state.running,
    refusal: () => state.refusal,
    tell: (outcome) => {
      if (state.reachable) state.told.push(outcome);
      return state.reachable;
    },
    version: OLD,
    pollMs: 1000,
    log: { warn() {} },
  });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return {
    state,
    apply,
    updater: made,
    downloaded: () => (downloaded.resolve(), settle()),
    failDownload: (why: string | Error) => (
      downloaded.reject(typeof why === "string" ? new Error(why) : why),
      settle()
    ),
  };
}

const kept = (over: Partial<KeptOutcome>): KeptOutcome => ({
  result: "failed",
  from: OLD,
  to: NEW,
  at: "2026-12-28T10:00:00.000Z",
  why: "it broke",
  cameBack: true,
  told: false,
  ...over,
});

describe("Cortex's update, before it stops", () => {
  it("downloads, holds new work, waits for what runs here, and only then stops Cortex", async () => {
    const t = updater();
    t.state.running = ["#1 One: Sail's Start planned tasks", "#2 Two: a review"];
    t.updater.begin(NEW);
    // Pressed twice, or from two pages.
    t.updater.begin(NEW);
    expect(t.updater.progress()).toEqual({ state: "downloading", version: NEW, waitingFor: [] });
    expect(t.state.held).toEqual([]);
    await t.downloaded();
    expect(t.state.held).toEqual([true]);
    expect(t.updater.progress()).toEqual({ state: "waiting", version: NEW, waitingFor: t.state.running });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.apply).not.toHaveBeenCalled();
    t.state.running = [];
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.apply).toHaveBeenCalledExactlyOnceWith(NEW);
    expect(t.updater.progress()?.state).toBe("restarting");
    expect(() => t.updater.cancel()).toThrow("too late");
  });

  it("changes nothing when the download is bad, and says why", async () => {
    const t = updater();
    t.updater.begin(NEW);
    await t.failDownload("The download doesn't match its checksum");
    expect(t.updater.progress()).toBeNull();
    const why = "The download doesn't match its checksum";
    expect(t.updater.outcome()).toMatchObject({ result: "failed", why, cameBack: false });
    expect(t.state.told).toHaveLength(1);
    expect(t.apply).not.toHaveBeenCalled();
    // Pressing it again tries again.
    t.updater.begin(NEW);
    expect(t.updater.outcome()).toBeNull();
  });

  it("refuses to start without the room, or while the server moves, and asks again before it stops Cortex", async () => {
    const t = updater();
    t.state.short = [{ folder: "/data", needed: 3 * GB, free: GB }];
    expect(() => t.updater.begin(NEW)).toThrow("needs 3.0 GB free where /data is, and 1.0 GB is");
    t.state.short = [];
    t.state.refusal = { why: "The server is moving.", passes: false };
    expect(() => t.updater.begin(NEW)).toThrow("moving");
    t.state.refusal = null;
    expect(t.updater.progress()).toBeNull();

    t.updater.begin(NEW);
    t.state.short = [{ folder: "/data", needed: 3 * GB, free: GB }];
    await t.downloaded();
    expect(t.updater.outcome()?.why).toContain("isn't enough disk space");
    expect(t.state.held).toEqual([true, false]);
    expect(t.apply).not.toHaveBeenCalled();
  });

  it("can be cancelled while it downloads and while it waits, and lets work start again", async () => {
    const t = updater();
    t.updater.begin(NEW);
    t.updater.cancel();
    expect(t.state.signal?.aborted).toBe(true);
    await t.failDownload("aborted");
    expect(t.updater.outcome()).toBeNull();
    expect(t.state.told).toEqual([]);

    t.updater.begin(NEW);
    t.state.running = ["a run"];
    await t.downloaded();
    t.updater.cancel();
    expect(t.state.held.at(-1)).toBe(false);
    t.state.running = [];
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.updater.progress()).toBeNull();
  });

  it("holds back what Cortex does by itself from the wait on, until it is cancelled", async () => {
    const t = updater();
    t.state.running = ["#1 Ship it: Sail's merge-ready"];
    expect(t.updater.holds()).toBe(false);
    t.updater.begin(NEW);
    expect(t.updater.holds()).toBe(false);
    await t.downloaded();
    expect(t.updater.holds()).toBe(true);
    t.updater.cancel();
    expect(t.updater.holds()).toBe(false);
  });

  it("goes on by itself when the service can't begin", async () => {
    const t = updater();
    t.apply.mockRejectedValueOnce(new Error("the service is stopping"));
    t.updater.begin(NEW);
    await t.downloaded();
    expect(t.updater.outcome()?.why).toBe("the service is stopping");
    expect(t.state.held.at(-1)).toBe(false);
  });

  it("tells the owner at a later start when it couldn't at this one, and starts Cortex either way", () => {
    const t = updater(kept({}));
    t.state.reachable = false;
    t.updater.start();
    expect(t.state.kept?.told).toBe(false);
    t.state.reachable = true;
    t.state.writable = false;
    expect(() => t.updater.start()).not.toThrow();
    // Told, though it couldn't be written down: the next start says the same again, which the board takes as one.
    expect([t.state.told.length, t.state.kept?.told]).toEqual([1, false]);
    t.state.writable = true;
    t.updater.start();
    expect(t.state.kept?.told).toBe(true);
    expect(new Set(t.state.told.map((outcome) => outcome.at)).size).toBe(1);
  });
});
