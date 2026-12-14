import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardBackError, BridgeUnreachableError, createBridgeChannel } from "./bridgeChannel.ts";

const MINUTE = 60_000;

describe("the bridge's board-away signal", () => {
  it("counts the board away from its last poll, or from the runner's start when it hasn't polled since", () => {
    let now = new Date("2026-01-05T10:00:00.000Z");
    const bridge = createBridgeChannel({ now: () => now });
    expect(bridge.lastPollAt()).toBeNull();
    // Just restarted: a board that polls every few seconds isn't away for the hours since its last poll before it.
    expect(bridge.awayMs()).toBe(0);
    now = new Date(now.getTime() + 10 * MINUTE);
    expect(bridge.awayMs()).toBe(10 * MINUTE);

    bridge.touch();
    expect(bridge.lastPollAt()).toEqual(now);
    expect(bridge.awayMs()).toBe(0);
    now = new Date(now.getTime() + 95 * MINUTE);
    expect(bridge.awayMs()).toBe(95 * MINUTE);
    expect(bridge.reachable()).toBe(false);
  });

  it("aborts the signal it gave on the board's next poll, and gives a fresh one after", () => {
    const bridge = createBridgeChannel();
    const signal = bridge.untilBoardPolls();
    expect(bridge.untilBoardPolls()).toBe(signal);
    expect(signal.aborted).toBe(false);
    bridge.touch();
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(BoardBackError);
    const next = bridge.untilBoardPolls();
    expect(next).not.toBe(signal);
    expect(next.aborted).toBe(false);
  });
});

describe("what a run asks its board", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for a board that is away, and gives up after a minute, while other questions fail at once", async () => {
    vi.useFakeTimers();
    const bridge = createBridgeChannel();
    await expect(bridge.request("callTool", {})).rejects.toBeInstanceOf(BridgeUnreachableError);
    const asked = bridge.request("callRunTool", { runId: "r" });
    const [question] = bridge.take();
    expect(question).toMatchObject({ method: "callRunTool" });
    bridge.reply({ id: question!.id, ok: true, result: "here" });
    await expect(asked).resolves.toBe("here");

    const lost = bridge.request("findRunPr", {}).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await lost).toBeInstanceOf(BridgeUnreachableError);
    // The board isn't asked what nobody waits for any more.
    expect(bridge.take()).toEqual([]);
  });
});
