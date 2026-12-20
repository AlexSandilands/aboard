import { START_GRANT_MS, type StartGrantReply } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { RunAbandonedError } from "../../sail/types.ts";
import { CortexUnreachableError } from "./cortexLink.ts";
import { startLeaseFor, type StartLeaseDeps } from "./startLease.ts";

// The runner's side of the start lease (ADR 0048): a grant holds over the connection it was asked on, for less than
// START_GRANT_MS from when it was asked, on the wall clock and the monotonic one both.

function setup(
  answer: () => StartGrantReply | Promise<StartGrantReply> = () => ({ granted: true }),
  signal?: AbortSignal,
) {
  const clock = { wall: Date.parse("2026-12-20T10:00:00Z"), mono: 1_000 };
  let epoch: number | null = 7;
  let revokedBelow = 0;
  const asks: Array<{ epoch: number | null; params: unknown }> = [];
  const slept: number[] = [];
  const deps: StartLeaseDeps = {
    cortex: () => ({
      epoch: () => epoch,
      ask: async (_method, params) => {
        asks.push({ epoch, params });
        return answer();
      },
    }),
    revoked: (_taskId, fence) => fence < revokedBelow,
    machineName: () => "engine",
    now: () => clock.wall,
    mono: () => clock.mono,
    sleep: (ms) => {
      slept.push(ms);
      clock.wall += ms;
      clock.mono += ms;
      return Promise.resolve();
    },
  };
  const lease = startLeaseFor(deps, { id: "job-1", taskId: "task-1", fence: 3, runId: "run-1" }, signal);
  return {
    lease,
    asks,
    slept,
    /** Time passes on both clocks. */
    pass: (ms: number) => ((clock.wall += ms), (clock.mono += ms)),
    clock,
    setEpoch: (n: number | null) => (epoch = n),
    revoke: (below: number) => (revokedBelow = below),
  };
}

const refusal = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(RunAbandonedError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("a start grant", () => {
  it("is asked for the job's task, count and run, and holds over the connection it was asked on", async () => {
    const { lease, asks, pass } = setup();
    await lease.check();
    expect(asks).toEqual([{ epoch: 7, params: { taskId: "task-1", fence: 3, jobId: "job-1", runId: "run-1" } }]);
    lease.holds();
    // Young enough: nothing is asked again.
    pass(START_GRANT_MS / 4);
    await lease.check();
    expect(asks).toHaveLength(1);
  });

  it("is asked again when it is old, and runs out at START_GRANT_MS", async () => {
    const { lease, asks, pass } = setup();
    await lease.check();
    pass(START_GRANT_MS - 1);
    lease.holds();
    pass(1);
    expect(await refusal(() => lease.holds())).toContain("ran out");
    await lease.check();
    expect(asks).toHaveLength(2);
  });

  it("is refused once the wall clock goes back past when it was asked", async () => {
    const { lease, clock } = setup();
    await lease.check();
    clock.wall -= 60_000;
    expect(await refusal(() => lease.holds())).toContain("ran out");
  });

  it("is refused when the wall clock goes back only part of the way: the monotonic clock still counts", async () => {
    const { lease, clock } = setup();
    await lease.check();
    // 110 s on, then the wall clock is set back 100 s: 10 s by the wall, 110 s by the monotonic clock.
    clock.mono += START_GRANT_MS + 10_000;
    clock.wall += 10_000;
    expect(await refusal(() => lease.holds())).toContain("ran out");
  });

  it("is refused after the computer slept, which the monotonic clock doesn't see", async () => {
    const { lease, clock } = setup();
    await lease.check();
    clock.wall += START_GRANT_MS + 1;
    expect(await refusal(() => lease.holds())).toContain("ran out");
  });

  it("holds only over the connection it was asked on: a new one asks again", async () => {
    const { lease, asks, setEpoch } = setup();
    await lease.check();
    setEpoch(8);
    expect(await refusal(() => lease.holds())).toContain("lost its connection");
    await lease.check();
    expect(asks.map((a) => a.epoch)).toEqual([7, 8]);
  });

  it("counts from when it was asked, so an answer that comes late holds no longer", async () => {
    let first = true;
    const state = { pass: (_ms: number) => {} };
    const { lease, asks, pass } = setup(() => {
      // The first answer comes after a whole grant's time; the next at once.
      if (first) state.pass(START_GRANT_MS);
      first = false;
      return { granted: true };
    });
    state.pass = pass;
    await lease.check();
    expect(asks).toHaveLength(2);
  });

  it("refuses when the answers keep coming too late", async () => {
    const box = { pass: (_ms: number) => {} };
    const { lease, pass } = setup(() => {
      box.pass(START_GRANT_MS);
      return { granted: true };
    });
    box.pass = pass;
    expect(await refusal(() => lease.check())).toContain("too late");
  });

  it("refuses with the board's reason", async () => {
    const { lease } = setup(() => ({ granted: false, refusal: "#3 is held by laptop", retryAt: null }));
    expect(await refusal(() => lease.check())).toBe("#3 is held by laptop");
  });

  it("waits out a refusal for now, and goes ahead once granted", async () => {
    let n = 0;
    const { lease, asks, slept, clock } = setup(() =>
      ++n < 3
        ? { granted: false, refusal: "moving", retryAt: new Date(clock.wall + 40_000).toISOString() }
        : { granted: true },
    );
    await lease.check();
    expect(asks).toHaveLength(3);
    // In steps of at most 15 s, so the board's answer is never long in coming.
    expect(slept.every((ms) => ms <= 15_000)).toBe(true);
  });

  it("refuses while the machine isn't connected", async () => {
    const { lease, setEpoch } = setup();
    setEpoch(null);
    expect(await refusal(() => lease.check())).toContain("isn't connected");
  });

  it("refuses when the board can't be asked, unless the grant it has still holds", async () => {
    let reachable = true;
    const { lease, pass } = setup(() => {
      if (!reachable) throw new CortexUnreachableError("down");
      return { granted: true };
    });
    await lease.check();
    reachable = false;
    // Old enough to be asked again, young enough to hold: it goes on under the one it has.
    pass(START_GRANT_MS * 0.75);
    await lease.check();
    pass(START_GRANT_MS * 0.25);
    expect(await refusal(() => lease.check())).toContain("couldn't be asked");
  });

  it("refuses work a loss or stop overtook, without asking", async () => {
    const { lease, asks, revoke } = setup();
    revoke(4);
    expect(await refusal(() => lease.check())).toContain("taken from engine or stopped");
    expect(asks).toHaveLength(0);
  });

  it("refuses a task's job on a store that works for no Cortex by then, rather than let it start unchecked", async () => {
    // The machine was told it was removed, or `connect stop` ran, before the job's handler started.
    const lease = startLeaseFor(
      { cortex: () => null, revoked: () => false, machineName: () => "engine" },
      { id: "j", taskId: "t", fence: 1 },
    );
    expect(await refusal(() => lease.check())).toContain("isn't connected");
  });

  it("lets nothing start once the job was cancelled while its grant was asked, though the answer grants it", async () => {
    const job = new AbortController();
    const cancelled = new Error("the review timed out");
    const { lease } = setup(() => {
      // Cancelled (a stop, its timeout) while the ask is out; the task's count didn't move, so Cortex grants it.
      job.abort(cancelled);
      return { granted: true };
    }, job.signal);
    await expect(lease.check()).rejects.toBe(cancelled);
    expect(() => lease.holds()).toThrow(cancelled);
  });

  it("doesn't fall back on the grant it has once a stop or loss came while it asked again", async () => {
    let whileAsking: (() => void) | null = null;
    const { lease, pass, revoke } = setup(() => {
      if (!whileAsking) return { granted: true };
      // The give-up arrives while the renewal is out (and this machine tells Cortex it took it); then the ask fails.
      whileAsking();
      throw new CortexUnreachableError("down");
    });
    await lease.check();
    pass(START_GRANT_MS * 0.75);
    whileAsking = () => revoke(4);
    expect(await refusal(() => lease.check())).toContain("taken from engine or stopped");
  });
});
