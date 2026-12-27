import { describe, expect, it } from "vitest";
import { BOARD_RESTARTED_ERROR, type SailRun } from "./sail.ts";
import {
  automationHints,
  failureStreak,
  fixAutomationPrompt,
  ORCHESTRATE_BUSY_RUNS,
  type AutomationHintInput,
  type AutomationWeek,
} from "./sailHealth.ts";
import { automationTitleOf } from "./sailRunHistory.ts";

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

const week = (over: Partial<AutomationWeek> = {}): AutomationWeek => ({
  automation: "fix_prs",
  since: "2026-11-01T00:00:00.000Z",
  runs: 0,
  failed: 0,
  deferred: 0,
  spendUsd: 0,
  wouldRun: 0,
  gaveUp: { review: 0, comments: 0 },
  lastGaveUp: { review: null, comments: null },
  days: [],
  lastRuns: [],
  ...over,
});

const input = (over: Partial<AutomationHintInput> = {}): AutomationHintInput => ({
  automation: { key: "fix_prs", title: "Fix PRs" },
  week: week(),
  boardConfig: { attempts: 3, commentAttempts: 5 },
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
      run({ status: "failed", error: `${BOARD_RESTARTED_ERROR} while this run was going` }),
      run({ dryRun: true, status: "skipped" }),
      run({ id: "r2", status: "failed", error: "b" }),
      run({ id: "r1", status: "failed", error: "c" }),
    ];
    expect(failureStreak(runs)).toEqual({ count: 3, last: "a", passing: false });
  });

  const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const LOCKED = "fatal: Unable to create '/w/app/.git/index.lock': File exists.";
  let ids = 0;
  const failed = (dedupeKey: string, error = LOCKED) =>
    run({ id: `f${(ids += 1)}`, dedupeKey, status: "failed", error });

  it("counts three reviewers of one pull request failing together once", () => {
    const reviewers = ["", "@rho4wu", "@rdx9rr"].map((slot) => failed(`review:pr:link-1:${HEAD}${slot}`));
    expect(failureStreak(reviewers)).toEqual({ count: 1, last: LOCKED, passing: true });
    // The 26 December pause: one clash each on two pull requests.
    const two = [failed(`review:pr:link-2:${HEAD}@rdx9rr:3`), ...reviewers];
    expect(failureStreak(two).count).toBe(2);
    // Tried again by hand, it is still the same pull request and head; the hand-off of its reviews too.
    const again = [failed(`retried:r0:review:pr:link-2:${HEAD}`), failed(`review:handoff:link-2:${HEAD}:review@1`)];
    expect(failureStreak([...again, ...two]).count).toBe(2);
    expect(failureStreak([failed(`review:pr:link-2:${"b".repeat(40)}`), ...two]).count).toBe(3);
  });

  it("counts other people's PRs, fixes and merges by pull request and head too, and any other run by itself", () => {
    const once = (...keys: string[]) => failureStreak(keys.map((key) => failed(key))).count;
    expect(
      once("review:repo:github.com/a/b#7:a1b2c3d4e5f6:r0", "review:repo:github.com/a/b#7:a1b2c3d4e5f6:r0:c5:a2"),
    ).toBe(1);
    expect(once("review:repo:github.com/a/b#7:a1b2c3d4e5f6:r0", "review:repo:github.com/a/b#8:a1b2c3d4e5f6:r0")).toBe(
      2,
    );
    expect(once(`fix:pr:l:${HEAD}:checks`, `fix:pr:l:${HEAD}:review@1`, `fix:resolve:l:${HEAD}:t1`)).toBe(1);
    expect(once(`merge:l:${HEAD}`, `merge:l:${HEAD}:2`)).toBe(1);
    // A custom automation's on new commits, tried again twice, and on a merged PR, whose head no longer moves.
    expect(once(`pr_head:l:${HEAD}`, `retried:a:pr_head:l:${HEAD}`, `retried:b:pr_head:l:${HEAD}`)).toBe(1);
    expect(once(`pr_head:l:${HEAD}`, `pr_head:l:${"b".repeat(40)}`, `pr_head:m:${HEAD}`)).toBe(3);
    expect(once("pr_merged:l", "retried:a:pr_merged:l", "pr_merged:m")).toBe(2);
    // Its other PR triggers don't name the head, which may have moved between two tries.
    expect(once("pr_checks:l:2026-01-05T10:00:00Z", "retried:a:pr_checks:l:2026-01-05T10:00:00Z")).toBe(2);
    // One task's start failing three times is three failures, as before.
    expect(once("start:t1:x", "retried:a:start:t1:x", "retried:b:start:t1:x")).toBe(3);
  });

  it("is passing only when every failure in the streak was", () => {
    const passes = failed("a");
    expect(failureStreak([passes, failed("b", "exited with code 1")]).passing).toBe(false);
    // The same pull request counts once, but its lasting failure still shows.
    const mixed = [failed(`review:pr:l:${HEAD}`), failed(`review:pr:l:${HEAD}@two`, "Authentication required")];
    expect(failureStreak(mixed)).toMatchObject({ count: 1, passing: false });
    // What came before a success isn't in it.
    expect(failureStreak([passes, run(), failed("c", "exited with code 1")]).passing).toBe(true);
    expect(failureStreak([]).passing).toBe(false);
  });
});

describe("automationHints", () => {
  it("offers to raise the attempt cap Fix PRs gave up at", () => {
    const hints = automationHints(
      input({ week: week({ gaveUp: { review: 4, comments: 1 }, lastGaveUp: { review: "g4", comments: "c1" } }) }),
    );
    expect(hints).toEqual([
      expect.objectContaining({
        id: "gave_up:fix_prs:review:g4",
        text: "Gave up on 4 PRs this week after running out of attempts on checks and reviews (the limit is 3).",
        action: { kind: "board_config", label: "Raise to 4", key: "attempts", value: 4 },
      }),
    ]);
  });

  it("raises the comment cap for review comments past 10, up to 20, and the other cap never past 10", () => {
    const comments = automationHints(
      input({ week: week({ gaveUp: { review: 0, comments: 2 }, lastGaveUp: { review: null, comments: "c2" } }) }),
    );
    expect(comments[0]?.action).toMatchObject({ key: "commentAttempts", value: 6 });
    const capped = automationHints(
      input({
        week: week({ gaveUp: { review: 3, comments: 0 }, lastGaveUp: { review: "g3", comments: null } }),
        boardConfig: { attempts: 10, commentAttempts: 5 },
      }),
    );
    expect(capped).toEqual([]);
    const gaveUpComments = week({ gaveUp: { review: 0, comments: 2 }, lastGaveUp: { review: null, comments: "c2" } });
    const pastTen = automationHints(input({ week: gaveUpComments, boardConfig: { attempts: 3, commentAttempts: 10 } }));
    expect(pastTen[0]?.action).toMatchObject({ key: "commentAttempts", value: 11 });
    expect(automationHints(input({ week: gaveUpComments, boardConfig: { attempts: 3, commentAttempts: 20 } }))).toEqual(
      [],
    );
  });

  it("asks an agent to fix three failures in the last five runs", () => {
    const lastRuns = [
      run({ id: "a", status: "failed", error: "exited with code 1" }),
      run({ id: "b" }),
      run({ id: "c", status: "failed", error: "exited with code 1" }),
      run({ id: "d", status: "failed", error: "exited with code 1" }),
      run({ id: "e" }),
    ];
    const [hint] = automationHints(
      input({ automation: { key: "review_prs", title: "Review PRs" }, week: week({ lastRuns }) }),
    );
    expect(hint).toMatchObject({
      id: "failing:review_prs:a",
      tone: "danger",
      text: "Failed 3 of its last 5 runs, all with “exited with code 1”.",
      action: { kind: "ask_agent", label: "Ask an agent to fix" },
    });
    expect(hint?.action.kind === "ask_agent" && hint.action.prompt).toContain("Review PRs");
  });

  it("doesn't count board restarts as failures", () => {
    const restarted = run({ status: "failed", error: `${BOARD_RESTARTED_ERROR} while this run was going` });
    const lastRuns = [restarted, restarted, run({ status: "failed", error: "x" }), run({ status: "failed" })];
    expect(automationHints(input({ week: week({ lastRuns }) }))).toEqual([]);
  });

  it("offers to flag Planned tasks when Start planned has none flagged", () => {
    const planned = {
      flagged: 0,
      unflagged: [
        { id: "t11", number: 11 },
        { id: "t9", number: 9 },
        { id: "t10", number: 10 },
      ],
    };
    const [hint] = automationHints(
      input({ automation: { key: "start_planned", title: "Start planned tasks" }, planned }),
    );
    expect(hint).toMatchObject({
      text: "3 Planned tasks have a plan but aren't flagged for Sail, so this won't start them.",
      action: { kind: "flag_tasks", label: "Flag #9, #10 and #11", taskIds: ["t9", "t10", "t11"] },
    });
    expect(
      automationHints(input({ automation: { key: "start_planned", title: "S" }, planned: { ...planned, flagged: 1 } })),
    ).toEqual([]);
  });

  it("suggests running Orchestrate less often when it runs a lot", () => {
    const busy = input({
      automation: { key: "orchestrate", title: "Orchestrate" },
      week: week({ runs: ORCHESTRATE_BUSY_RUNS }),
      boardConfig: { everyMinutes: 30 },
    });
    expect(automationHints(busy)[0]?.action).toEqual({
      kind: "board_config",
      label: "Every 60 minutes",
      key: "everyMinutes",
      value: 60,
    });
    expect(automationHints({ ...busy, week: week({ runs: ORCHESTRATE_BUSY_RUNS - 1 }) })).toEqual([]);
    // Once the interval changes, only the runs since count: the hint doesn't ask again straight away.
    expect(automationHints({ ...busy, boardConfig: { everyMinutes: 60 }, runsSinceConfigChange: 3 })).toEqual([]);
  });
});

describe("fixAutomationPrompt", () => {
  it("lists only the failures, with their output tails", () => {
    const prompt = fixAutomationPrompt("Nightly", [
      run({ id: "f1", status: "failed", error: "boom", detail: "Traceback…" }),
      run({ id: "ok" }),
    ]);
    expect(prompt).toContain("Run f1");
    expect(prompt).toContain("Traceback…");
    expect(prompt).not.toContain("Run ok");
  });
});

describe("automationTitleOf", () => {
  const catalogue = [{ key: "review_prs", title: "Review PRs" }];
  it("never shows a raw key", () => {
    expect(automationTitleOf(catalogue, "review_prs")).toBe("Review PRs");
    expect(automationTitleOf(catalogue, "fix_pr_findings")).toBe("Fix PR findings");
    expect(automationTitleOf(catalogue, "unblock_dependents")).toBe("Unblock dependents");
    expect(automationTitleOf(catalogue, "custom:abc")).toBe("Removed custom automation");
    expect(automationTitleOf(catalogue, "nightly_sync")).toBe("Nightly sync");
  });
});
