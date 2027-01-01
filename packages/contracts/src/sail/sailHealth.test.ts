import { describe, expect, it } from "vitest";
import { BOARD_RESTARTED_ERROR, type SailRun } from "./sail.ts";
import { failureStreak } from "./sailHealth.ts";

const run = (over: Partial<SailRun> = {}): SailRun => ({
  id: "r1",
  automation: "review_prs",
  taskId: null,
  projectId: "p1",
  dedupeKey: "k",
  status: "succeeded",
  summary: "Did it",
  dryRun: false,
  runner: null,
  sessionId: null,
  threadUrl: null,
  worktreePath: null,
  costUsd: null,
  detail: null,
  exitCode: null,
  error: null,
  deferred: null,
  needsAttention: false,
  dismissedAt: null,
  output: null,
  model: null,
  createdAt: "2026-11-07T10:00:00.000Z",
  startedAt: null,
  finishedAt: "2026-11-07T10:01:00.000Z",
  updatedAt: "2026-11-07T10:01:00.000Z",
  ...over,
});

describe("failureStreak", () => {
  it("counts failures up to the newest success", () => {
    const runs = [
      run({ id: "r4", status: "failed", error: "boom" }),
      run({ id: "r3", status: "failed", error: "older" }),
      run({ id: "r2" }),
      run({ id: "r1", status: "failed" }),
    ];
    expect(failureStreak(runs)).toEqual({ count: 2, last: "boom", passing: false });
  });

  it("neither counts nor stops at skips, dry runs and board restarts", () => {
    const runs = [
      run({ id: "r3", status: "failed", error: "a" }),
      run({ status: "skipped", deferred: "head_moved" }),
      run({ id: "restarted", status: "failed", error: `${BOARD_RESTARTED_ERROR} while this run was going` }),
      run({ dryRun: true }),
      run({ id: "r2", status: "failed", error: "b" }),
      run({ id: "r1", status: "failed", error: "c" }),
    ];
    expect(failureStreak(runs)).toEqual({ count: 3, last: "a", passing: false });
  });
});
