import { clockTime, type SailAutomation, type SailRun, type SailStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  boardModeToSave,
  boardSwitchValue,
  modeDescription,
  restoreMode,
  retryTitle,
  automationTitle,
  dismissableRun,
  entryFor,
  hasEpicAutomations,
  scopeAutomations,
  epicActiveRuns,
  epicPillState,
  flagRetryRun,
  formatCost,
  isClockTime,
  parseLimit,
  parseNumberField,
  stepNumberField,
  pillState,
  pillTooltip,
  projectActiveRuns,
  runsSummary,
  runStatusLabel,
  scheduledAgentRuns,
  scheduledAnswerOf,
  summaryRun,
  taskActiveRun,
  taskActiveRuns,
  withConfigValue,
  runReviewer,
  visibleRuns,
} from "./sail.logic";

const run = (
  taskId: string | null,
  projectId: string | null,
  status: "queued" | "running" = "running",
  epicId: string | null = null,
) => ({
  id: `${taskId}-${projectId}`,
  automation: "review_prs",
  taskId,
  projectId,
  status,
  summary: "review PR #1",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: status === "queued" ? null : "2026-01-01T00:00:00.000Z",
  runner: null,
  checksOnly: false,
  epicId,
});

const status = (active: SailStatus["active"] = [], paused = false): SailStatus => ({ paused, active });

describe("pillState", () => {
  const on = [{ enabled: false }, { enabled: true }];
  it("is off when nothing is on for the project, or the scope hasn't loaded", () => {
    expect(pillState(status(), "p1", [{ enabled: false }])).toBe("off");
    expect(pillState(status(), "p1", [])).toBe("off");
    expect(pillState(status(), "p1", undefined)).toBe("off");
  });

  it("is active while a run in this project is going, whatever the switches or pause say", () => {
    const going = status([run("t1", "p1")], true);
    expect(pillState(going, "p1", on)).toBe("active");
    expect(pillState(going, "p1", [{ enabled: false }])).toBe("active");
  });

  it("ignores runs in other projects and board-wide runs", () => {
    expect(pillState(status([run("t1", "p2"), run(null, null)]), "p1", on)).toBe("idle");
  });

  it("shows paused for an enabled project when Pause Sail is set", () => {
    expect(pillState(status([], true), "p1", on)).toBe("paused");
    expect(pillState(status([], true), "p1", [{ enabled: false }])).toBe("off");
  });
});

describe("scopeAutomations", () => {
  const all = [
    { key: "unblock", epicScope: true },
    { key: "archive", epicScope: false },
    { key: "recurring", epicScope: false },
    { key: "switchless", epicScope: true, alwaysOn: true },
  ];
  it("leaves out an automation with no switch, and for an epic those that don't apply to epics", () => {
    expect(scopeAutomations(all, false).map((a) => a.key)).toEqual(["unblock", "archive", "recurring"]);
    expect(scopeAutomations(all, true).map((a) => a.key)).toEqual(["unblock"]);
  });

  it("has nothing for an epic's button to open unless some automation applies to epics", () => {
    expect(hasEpicAutomations(all)).toBe(true);
    expect(hasEpicAutomations(all.filter((a) => !a.epicScope))).toBe(false);
    expect(hasEpicAutomations([])).toBe(false);
  });
});

describe("epicPillState", () => {
  const on = [{ enabled: false }, { enabled: true }];
  it("is active while a run on one of the epic's tasks is going, whatever the switches or pause say", () => {
    const going = status([run("t1", "p1", "running", "e1")], true);
    expect(epicPillState(going, "e1", on)).toBe("active");
    expect(epicPillState(going, "e1", [{ enabled: false }])).toBe("active");
  });

  it("ignores runs in other epics, loose runs and runs only in the same project", () => {
    const others = status([run("t1", "p1", "running", "e2"), run("t2", "p1")]);
    expect(epicPillState(others, "e1", on)).toBe("idle");
    expect(epicActiveRuns(others, "e1")).toEqual([]);
  });
});

describe("active runs", () => {
  it("finds a project's runs and a task's run", () => {
    const s = status([run("t1", "p1"), run("t2", "p1", "queued"), run("t3", "p2")]);
    expect(projectActiveRuns(s, "p1")).toHaveLength(2);
    expect(taskActiveRuns(s, "t2")).toHaveLength(1);
    expect(taskActiveRuns(s, "nope")).toEqual([]);
    expect(taskActiveRun(s, "t2")?.status).toBe("queued");
    expect(taskActiveRun(s, "nope")).toBeUndefined();
    expect(taskActiveRun(undefined, "t1")).toBeUndefined();
  });

  it("words the tooltip by state", () => {
    expect(pillTooltip("active", "Starting #1 · Looking over tasks")).toBe("Starting #1 · Looking over tasks");
    expect(pillTooltip("off", "")).toBe("Sail is off for this project");
    expect(pillTooltip("paused", "", "epic")).toBe("Sail is on for this epic, but paused");
  });
});

describe("board switch", () => {
  it("shows no row (inherit) as Off", () => {
    expect(boardSwitchValue("inherit")).toBe("off");
    expect(boardSwitchValue("off")).toBe("off");
    expect(boardSwitchValue("on")).toBe("on");
  });

  it("saves Off as inherit, so the row goes unless it holds config", () => {
    expect(boardModeToSave("off")).toBe("inherit");
    expect(boardModeToSave("on")).toBe("on");
  });
});

describe("restoreMode", () => {
  it("brings back the last on-mode, else Preview for one that never ran, else On", () => {
    expect(restoreMode({ lastOnMode: "on" }, false)).toBe("on");
    expect(restoreMode({ lastOnMode: "preview" }, true)).toBe("preview");
    expect(restoreMode({ lastOnMode: null }, false)).toBe("preview");
    expect(restoreMode({ lastOnMode: null }, true)).toBe("on");
  });
});

describe("Preview wording", () => {
  it("says a check script still runs for real, and only where there is one", () => {
    expect(modeDescription("preview", { needsAgent: true }, true)).toMatch(/check script still runs for real/);
    expect(modeDescription("preview", { needsAgent: true }, false)).not.toMatch(/script/);
    expect(modeDescription("on", { needsAgent: false }, false)).toMatch(/starts no agent/);
  });
});

describe("config forms", () => {
  const automation = {
    key: "a",
    title: "A",
    description: "",
    needsAgent: false,
    epicScope: true,
    needsRepo: false,
    alwaysOn: false,
    group: "yours",
    blocked: null,
    needs: null,
    fields: [],
    defaults: { budget: 2 },
    improve: null,
  } satisfies SailAutomation;

  it("stands in for an entry that hasn't loaded", () => {
    expect(entryFor(undefined, automation)).toMatchObject({
      automation: "a",
      mode: "inherit",
      config: {},
      effectiveConfig: { budget: 2 },
    });
  });

  it("sets a key, or clears it so it inherits, without touching the others", () => {
    expect(withConfigValue({ budget: 5, tier: "fast" }, "budget", 7)).toEqual({ budget: 7, tier: "fast" });
    expect(withConfigValue({ budget: 5, tier: "fast" }, "budget", undefined)).toEqual({ tier: "fast" });
  });

  it("parses a number field: empty inherits, out of range or text is rejected", () => {
    const field = { min: 1, max: 10 };
    expect(parseNumberField("", field)).toBeUndefined();
    expect(parseNumberField(" 4.5 ", field)).toBe(4.5);
    expect(parseNumberField("0", field)).toBeNull();
    expect(parseNumberField("11", field)).toBeNull();
    expect(parseNumberField("abc", field)).toBeNull();
    expect(parseNumberField("-3", {})).toBe(-3);
  });

  it("steps a number field from what it shows, within its range", () => {
    const field = { min: 1, max: 5 };
    expect(stepNumberField("3", 3, field, 1)).toBe(4);
    expect(stepNumberField("3", 3, field, -1)).toBe(2);
    // The typed text wins over the saved value; empty or invalid text steps from the saved value.
    expect(stepNumberField("4", 2, field, 1)).toBe(5);
    expect(stepNumberField("", 2, field, 1)).toBe(3);
    expect(stepNumberField("abc", 2, field, -1)).toBe(1);
    // Nothing saved: from the bottom of the range.
    expect(stepNumberField("", undefined, field, 1)).toBe(2);
    // At a limit it can't move; past one it comes back into range.
    expect(stepNumberField("5", 5, field, 1)).toBeNull();
    expect(stepNumberField("1", 1, field, -1)).toBeNull();
    expect(stepNumberField("9", 3, field, -1)).toBe(5);
    expect(stepNumberField("0.1", 0, { step: 0.2 }, 1)).toBe(0.3);
  });

  it("accepts only a complete 24-hour HH:MM time", () => {
    expect(["00:00", "09:05", "23:59"].every(isClockTime)).toBe(true);
    for (const bad of ["", "9:05", "24:00", "12:60", "12:5", "12:00:00", "ab:cd"]) expect(isClockTime(bad)).toBe(false);
  });
});

describe("parseLimit", () => {
  const whole = { min: 1, max: 1000, integer: true };
  it("treats empty as no limit", () => {
    expect(parseLimit("  ", whole)).toBeNull();
  });

  it("accepts numbers in range and rejects the rest", () => {
    expect(parseLimit("25", whole)).toBe(25);
    expect(parseLimit("0", whole)).toBeUndefined();
    expect(parseLimit("1001", whole)).toBeUndefined();
    expect(parseLimit("2.5", whole)).toBeUndefined();
    expect(parseLimit("x", whole)).toBeUndefined();
    expect(parseLimit("2.5", { min: 0.01, max: 100, integer: false })).toBe(2.5);
  });
});

describe("runs", () => {
  it("labels statuses, telling a dry run from a skip", () => {
    expect(runStatusLabel({ status: "skipped", dryRun: true })).toBe("Preview");
    expect(runStatusLabel({ status: "skipped", dryRun: false })).toBe("Skipped");
    expect(runStatusLabel({ status: "skipped", dryRun: false, deferred: "head_moved" })).toBe("Deferred: head moved");
    const retryAt = "2026-11-28T19:54:00.000Z";
    expect(
      runStatusLabel({
        status: "skipped",
        dryRun: false,
        deferred: "rate_limited",
        output: { rateLimitedHost: "github.com", retryAt },
      }),
    ).toBe(`Deferred: API rate limit until ${clockTime(retryAt)}`);
    expect(runStatusLabel({ status: "skipped", dryRun: false, deferred: "rate_limited", output: null })).toBe(
      "Deferred: API rate limit",
    );
    expect(runStatusLabel({ status: "succeeded", dryRun: false })).toBe("Done");
    expect(runStatusLabel({ status: "failed", dryRun: false, dedupeKey: "retried:r1:review:pr:l1:abc" })).toBe(
      "Failed, retried",
    );
    expect(runStatusLabel({ status: "skipped", dryRun: false, dedupeKey: "retried:r1:start:t1:x" })).toBe("Retried");
  });

  it("formats cost, keeping sub-cent amounts visible", () => {
    expect(formatCost(null)).toBeNull();
    expect(formatCost(0.4213)).toBe("$0.42");
    expect(formatCost(0.004)).toBe("$0.004");
    expect(formatCost(0)).toBe("$0.00");
  });

  it("names an automation that is no longer in the catalogue plainly", () => {
    expect(automationTitle([{ key: "a", title: "Archive done" }], "a")).toBe("Archive done");
    expect(automationTitle([], "fix_pr_findings")).toBe("Fix PR findings");
    expect(automationTitle([], "gone_away")).toBe("Gone away");
  });

  it("summarizes a task's runs", () => {
    expect(runsSummary([])).toBe("No runs");
    expect(runsSummary([{ status: "succeeded", needsAttention: false }])).toBe("1 run");
    expect(
      runsSummary([
        { status: "running", needsAttention: false },
        { status: "failed", needsAttention: true },
      ]),
    ).toBe("2 runs · 1 running · 1 needs attention");
  });
});

describe("dismissableRun", () => {
  const flaggedRun = (id: string, patch: Partial<SailRun> = {}) => ({
    id,
    needsAttention: true,
    dismissedAt: null,
    dryRun: false,
    ...patch,
  });
  const flagged = [{ kind: "sail" }];

  it("offers the newest flagged run while the task still carries a Sail flag", () => {
    expect(dismissableRun([flaggedRun("new"), flaggedRun("old")], flagged)?.id).toBe("new");
  });

  it("offers nothing once the flag has cleared, even if a run is still marked flagged", () => {
    expect(dismissableRun([flaggedRun("a")], [])).toBeNull();
    expect(dismissableRun([flaggedRun("a")], [{ kind: "attention_request" }])).toBeNull();
  });

  it("skips runs that are dismissed, unflagged or dry", () => {
    const runs = [
      flaggedRun("dismissed", { dismissedAt: "2026-10-18T00:00:00.000Z" }),
      flaggedRun("plain", { needsAttention: false }),
      flaggedRun("dry", { dryRun: true }),
    ];
    expect(dismissableRun(runs, flagged)).toBeNull();
    expect(dismissableRun([...runs, flaggedRun("live")], flagged)?.id).toBe("live");
  });
});

describe("flagRetryRun", () => {
  const base: SailRun = {
    id: "r1",
    automation: "review_prs",
    taskId: "t1",
    projectId: "p1",
    dedupeKey: "review:pr:l1:abc",
    status: "skipped",
    summary: "PR #3 changed after Review PRs' last round",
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
    needsAttention: true,
    dismissedAt: null,
    output: null,
    model: null,
    createdAt: "2026-11-28T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    updatedAt: "2026-11-28T10:00:00.000Z",
  };
  const flagged = [{ kind: "sail" }];
  const pause = { automation: "review_prs", projectId: "p1", projectTitle: "P", reason: "", pausedAt: "" };

  it("offers the flagged run when its row would offer Retry", () => {
    expect(flagRetryRun([base], flagged, [])?.id).toBe("r1");
  });

  it("offers nothing without a Sail flag on the task", () => {
    expect(flagRetryRun([base], [], [])).toBeNull();
  });

  it("offers nothing for a flag a later run of its automation superseded", () => {
    const later = { ...base, id: "r2", needsAttention: false, status: "succeeded" as const };
    expect(flagRetryRun([later, base], flagged, [])).toBeNull();
  });

  it("offers nothing while the automation is paused in the run's project", () => {
    expect(flagRetryRun([base], flagged, [pause])).toBeNull();
    expect(flagRetryRun([base], flagged, [{ ...pause, projectId: "p2" }])?.id).toBe("r1");
  });

  it("offers nothing for a deferred, dry, already retried or succeeded run", () => {
    expect(flagRetryRun([{ ...base, deferred: "head_moved" }], flagged, [])).toBeNull();
    expect(flagRetryRun([{ ...base, dryRun: true }], flagged, [])).toBeNull();
    expect(flagRetryRun([{ ...base, dedupeKey: "retried:r0:review:pr:l1:abc" }], flagged, [])).toBeNull();
    expect(flagRetryRun([{ ...base, status: "succeeded" }], flagged, [])).toBeNull();
  });
});

describe("retryTitle", () => {
  const review = (output: Record<string, unknown> | null) => ({
    automation: "review_prs",
    dedupeKey: "review:pr:l1:abc",
    output,
  });

  it("says what Retry grants for a run that stopped at a limit", () => {
    expect(retryTitle(review({ roundsUsedUp: true, linkId: "l1" }))).toBe("Allow one more review round");
    expect(retryTitle(review({ conflictReviewsUsedUp: true }))).toBe("Allow one more conflict resolution review");
    expect(retryTitle({ automation: "fix_prs", dedupeKey: "fix:gave_up:l1:checks", output: null })).toBe(
      "Give Fix PRs a fresh set of attempts on this PR",
    );
  });

  it("falls back to the generic text, for Review PRs' other skips and failures too", () => {
    const generic = "Let Sail try this again on its next pass";
    expect(retryTitle(review(null))).toBe(generic);
    expect(retryTitle(review({ retry: true }))).toBe(generic);
    expect(retryTitle({ automation: "fix_prs", dedupeKey: "fix:pr:l1:abc", output: null })).toBe(generic);
  });
});

describe("summaryRun", () => {
  const flaggedRun = (id: string, patch: Partial<SailRun> = {}) => ({
    id,
    needsAttention: true,
    dismissedAt: null,
    dryRun: false,
    ...patch,
  });
  const plain = (id: string) => flaggedRun(id, { needsAttention: false });
  const flagged = [{ kind: "sail" }];

  it("shows the run the Dismiss belongs to as flagged, ahead of a newer one", () => {
    const shown = summaryRun([plain("newest"), flaggedRun("old")], flagged);
    expect(shown.run?.id).toBe("old");
    expect(shown.flagged).toBe(true);
  });

  it("falls back to the newest run when the task no longer carries the flag", () => {
    const shown = summaryRun([plain("newest"), flaggedRun("stale")], []);
    expect(shown.run?.id).toBe("newest");
    expect(shown.flagged).toBe(false);
  });

  it("does not flag a dry or dismissed run, which has no Dismiss", () => {
    const runs = [flaggedRun("dry", { dryRun: true }), flaggedRun("done", { dismissedAt: "2026-10-18T00:00:00.000Z" })];
    expect(summaryRun(runs, flagged)).toEqual({ run: runs[0], flagged: false });
  });
});

describe("scheduled agent runs", () => {
  const scheduled = (automation: string, patch: Partial<SailRun> = {}) =>
    ({ automation, taskId: null, dryRun: false, output: null, ...patch }) as SailRun;

  it("keeps one automation's real task-less runs, newest first, up to the limit", () => {
    const runs = [
      scheduled("custom:a", { id: "1" }),
      scheduled("custom:b", { id: "2" }),
      scheduled("custom:a", { id: "3", dryRun: true }),
      scheduled("custom:a", { id: "4", taskId: "t" }),
      scheduled("custom:a", { id: "5" }),
      scheduled("custom:a", { id: "6" }),
    ];
    expect(scheduledAgentRuns(runs, "custom:a", 2).map((r) => r.id)).toEqual(["1", "5"]);
    expect(scheduledAgentRuns(undefined, "custom:a", 2)).toEqual([]);
  });

  it("reads the summary and handover a run left", () => {
    const output = { kind: "scheduled_agent", summary: "Did it", handover: "Holding #7" };
    expect(scheduledAnswerOf({ output })).toEqual(output);
    expect(scheduledAnswerOf({ output: null })).toBeNull();
    expect(scheduledAnswerOf({ output: { kind: "pr_review", summary: "x" } })).toBeNull();
  });
});

describe("runReviewer", () => {
  const review = {
    kind: "pr_review",
    linkId: "l1",
    prUrl: "https://github.com/o/r/pull/1",
    headOid: "abc",
    round: 1,
    maxRounds: 3,
    reviewUrl: "https://github.com/o/r/pull/1#r",
    reviewId: 9,
    counts: { blocking: 0, major: 1, minor: 0, nit: 0 },
    fyi: 0,
    threshold: "minor",
    actionable: 1,
    handoff: "fix",
  };
  const model = { provider: "claude-code", model: "opus", effort: null, source: "automation" };

  it("names the reviewer its review records, else the model the run ran on", () => {
    const reviewer = { slotId: "codex", provider: "codex", model: "gpt-6.1-sol" };
    expect(runReviewer({ automation: "review_prs", output: { ...review, reviewer }, model })).toEqual({
      kind: "reviewer",
      provider: "codex",
      label: "Codex · gpt-6.1-sol",
    });
    expect(runReviewer({ automation: "review_prs", output: null, model })).toEqual({
      kind: "reviewer",
      provider: "claude-code",
      label: "Claude Code · opus",
    });
  });

  it("counts a hand-off's reviewers, and says nothing for other automations or a run with no model", () => {
    const handoff = { kind: "review_handoff", linkId: "l1", headOid: "abc", handoff: "fix", reviewers: 2 };
    expect(runReviewer({ automation: "review_prs", output: handoff, model: null })).toEqual({
      kind: "handoff",
      reviewers: 2,
      finished: 2,
    });
    const partial = { ...handoff, finished: 1 };
    expect(runReviewer({ automation: "review_prs", output: partial, model: null })).toEqual({
      kind: "handoff",
      reviewers: 2,
      finished: 1,
    });
    expect(runReviewer({ automation: "fix_prs", output: null, model })).toBeNull();
    expect(runReviewer({ automation: "review_prs", output: null, model: null })).toBeNull();
  });
});

describe("visibleRuns", () => {
  type Row = Pick<SailRun, "id" | "status" | "needsAttention" | "dismissedAt" | "dryRun">;
  const row = (id: string, patch: Partial<Row> = {}): Row => ({
    id,
    status: "succeeded",
    needsAttention: false,
    dismissedAt: null,
    dryRun: false,
    ...patch,
  });
  const ids = (rows: readonly Row[]) => rows.map((r) => r.id);
  const open = { folded: false, expanded: false };
  const flagged = [{ kind: "sail" }];

  it("shows every run when there are no more than the cap", () => {
    const runs = [row("a"), row("b"), row("c")];
    expect(visibleRuns(runs, [], open)).toEqual({ shown: runs, hiddenCount: 0, olderCount: 0 });
  });

  it("caps the list at the latest runs, newest first", () => {
    const runs = ["a", "b", "c", "d", "e"].map((id) => row(id));
    const result = visibleRuns(runs, [], open);
    expect(ids(result.shown)).toEqual(["a", "b", "c"]);
    expect(result.hiddenCount).toBe(2);
    expect(result.olderCount).toBe(2);
  });

  it("shows them all when expanded, and still counts what the cap would hide", () => {
    const runs = ["a", "b", "c", "d"].map((id) => row(id));
    const result = visibleRuns(runs, [], { folded: false, expanded: true });
    expect(ids(result.shown)).toEqual(["a", "b", "c", "d"]);
    expect(result.hiddenCount).toBe(0);
    expect(result.olderCount).toBe(1);
  });

  it("keeps only active and flagged runs when folded, even when expanded", () => {
    const runs = [
      row("done"),
      row("running", { status: "running" }),
      row("flagged", { status: "failed", needsAttention: true }),
      row("queued", { status: "queued" }),
      row("old"),
    ];
    const result = visibleRuns(runs, flagged, { folded: true, expanded: true });
    expect(ids(result.shown)).toEqual(["running", "flagged", "queued"]);
    expect(result.hiddenCount).toBe(2);
  });

  it("shows nothing folded when no run needs you", () => {
    expect(visibleRuns([row("a"), row("b")], [], { folded: true, expanded: false })).toMatchObject({
      shown: [],
      hiddenCount: 2,
    });
  });

  it("keeps a flagged run older than the cap, in its place", () => {
    const runs = [row("a"), row("b"), row("c"), row("d"), row("flagged", { status: "failed", needsAttention: true })];
    const result = visibleRuns(runs, flagged, open);
    expect(ids(result.shown)).toEqual(["a", "b", "c", "flagged"]);
    expect(result.hiddenCount).toBe(1);
    expect(result.olderCount).toBe(1);
  });

  it("doesn't pin a flagged run once the task's flag has cleared", () => {
    const runs = [row("a"), row("b"), row("c"), row("flagged", { status: "failed", needsAttention: true })];
    expect(ids(visibleRuns(runs, [], open).shown)).toEqual(["a", "b", "c"]);
  });
});
