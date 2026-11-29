import { EMPTY_TOKEN_USAGE, UNSTICK_STALE_PREFIX, type TokenUsage } from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { defaultRunGit, type RunGit } from "../integrations/backup.ts";
import { git } from "../test/gitRepo.ts";
import { createTestHarness } from "../test/harness.ts";
import { dayBoundaries, weekBoundaries } from "./stats.ts";

// Local time throughout, as the weeks are: 2026-10-12 is a Monday.
const at = (day: number, hour = 9, month = 9) => new Date(2026, month, day, hour);
const HOUR = 3_600_000;
const plan = { phases: [{ title: "Build", steps: [{ title: "a" }] }] };

afterEach(() => vi.useRealTimers());

function setup() {
  // Only Date is ours: everything is stamped with it, and the clock is moved by hand.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(14, 12));
  const h = createTestHarness();
  const s = h.services;
  const alpha = s.projects.create({ title: "Alpha", workspaceRoot: "/work/alpha" });
  const beta = s.projects.create({ title: "Beta", workspaceRoot: "/work/beta" });
  const clock = (when: Date) => vi.setSystemTime(when);
  const task = (projectId: string, title: string) => s.tasks.create({ projectId, title, plan });
  const finish = (id: string) => s.tasks.move(id, { status: "done" }, "agent");
  const stats = (weeks: 1 | 4 | 12 | 52 = 4, projectId?: string) =>
    s.stats.weekly(weeks, projectId ? [projectId] : undefined);
  const values = async (name: string, weeks: 1 | 4 | 12 | 52 = 4, projectId?: string) =>
    (await stats(weeks, projectId)).series[name]!;
  return { ...h, s, alpha, beta, clock, task, finish, stats, values };
}

describe("weekBoundaries", () => {
  it("starts each week on Monday at local midnight, ending after the current week", () => {
    const bounds = weekBoundaries(at(14, 12), 3);
    expect(bounds).toEqual([new Date(2026, 8, 28), new Date(2026, 9, 5), new Date(2026, 9, 12), new Date(2026, 9, 19)]);
    expect(bounds.every((d) => d.getDay() === 1 && d.getHours() === 0)).toBe(true);
  });

  it("starts every week at midnight across a clock change", () => {
    const zone = process.env.TZ;
    try {
      // New York puts its clocks forward on 2026-03-08 and back on 2026-11-01.
      process.env.TZ = "America/New_York";
      const bounds = weekBoundaries(new Date(2026, 10, 18, 12), 52);
      expect(bounds.some((d) => d.getTimezoneOffset() !== bounds[0]!.getTimezoneOffset())).toBe(true);
      expect(bounds.every((d) => d.getDay() === 1 && d.getHours() === 0)).toBe(true);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("puts a Sunday night in the week that ends, and Monday midnight in the one that starts", () => {
    expect(weekBoundaries(at(18, 23), 1)).toEqual([new Date(2026, 9, 12), new Date(2026, 9, 19)]);
    expect(weekBoundaries(at(19, 0), 1)).toEqual([new Date(2026, 9, 19), new Date(2026, 9, 26)]);
  });
});

describe("dayBoundaries", () => {
  it("starts each day at local midnight, ending after today", () => {
    const bounds = dayBoundaries(at(14, 12), 3);
    expect(bounds).toEqual([
      new Date(2026, 9, 12),
      new Date(2026, 9, 13),
      new Date(2026, 9, 14),
      new Date(2026, 9, 15),
    ]);
  });

  it("starts every day at midnight across a clock change", () => {
    const zone = process.env.TZ;
    try {
      // New York puts its clocks back on 2026-11-01, so that day has 25 hours.
      process.env.TZ = "America/New_York";
      const bounds = dayBoundaries(new Date(2026, 10, 3, 12), 14);
      expect(bounds.some((d) => d.getTimezoneOffset() !== bounds[0]!.getTimezoneOffset())).toBe(true);
      expect(bounds.every((d) => d.getHours() === 0)).toBe(true);
      expect(bounds.map((d) => d.getDate())).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 1, 2, 3, 4]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe("stats.weekly", () => {
  it("returns the period's buckets, the previous period's start and every fixed series, zeroed on an empty board", async () => {
    const { stats } = setup();
    const res = await stats(4);
    expect(res.buckets).toHaveLength(4);
    expect(res.buckets[0]!.start).toBe(new Date(2026, 8, 21).toISOString());
    expect(res.buckets.at(-1)).toEqual({
      start: new Date(2026, 9, 12).toISOString(),
      end: new Date(2026, 9, 19).toISOString(),
    });
    expect(res.from).toBe(res.buckets[0]!.start);
    expect(res.to).toBe(res.buckets.at(-1)!.end);
    expect(res.previousFrom).toBe(new Date(2026, 7, 24).toISOString());
    expect(res.projects).toEqual([]);
    expect(res.series.tasks_created).toEqual({ unit: "count", values: [0, 0, 0, 0], total: 0, previousTotal: 0 });
    expect(res.series["cycle_time.created_to_done"]).toEqual({
      unit: "ms",
      values: [null, null, null, null],
      total: null,
      previousTotal: null,
    });
    expect(Object.keys(res.series)).toEqual(expect.arrayContaining(["prs_merged", "autopilot.cost_usd"]));
    expect((await stats(52)).buckets).toHaveLength(52);
  });

  it("counts tasks created and finished in the week they happened, with the previous period's total beside", async () => {
    const { alpha, clock, task, finish, values } = setup();
    clock(at(1, 9, 8)); // 2026-09-01, in the previous period
    const old = task(alpha.id, "Old");
    finish(old.id);
    clock(at(11, 22)); // Sunday night: the week before the current one
    const sunday = task(alpha.id, "Sunday");
    clock(at(12, 0)); // Monday midnight: the current week
    const monday = task(alpha.id, "Monday");
    clock(at(13, 9));
    finish(monday.id);
    finish(sunday.id);
    clock(at(14, 12));

    expect(await values("tasks_created")).toEqual({ unit: "count", values: [0, 0, 1, 1], total: 2, previousTotal: 1 });
    expect(await values("tasks_completed")).toEqual({
      unit: "count",
      values: [0, 0, 0, 2],
      total: 2,
      previousTotal: 1,
    });
  });

  it("shows one week by day: the last 7 days ending today, against the 7 before", async () => {
    const { alpha, clock, task, finish, stats, values } = setup();
    clock(at(1, 9, 8)); // 2026-09-01, before both periods
    finish(task(alpha.id, "Old").id);
    clock(at(5, 10)); // Monday the 5th, the first day of the previous period
    finish(task(alpha.id, "Previous").id);
    clock(at(8, 10)); // Thursday the 8th, the last 7 days start on the 8th
    finish(task(alpha.id, "First day").id);
    clock(at(14, 9)); // today
    finish(task(alpha.id, "Today a").id);
    finish(task(alpha.id, "Today b").id);
    clock(at(14, 12));

    const week = await stats(1);
    expect(week.bucket).toBe("day");
    expect(week.weeks).toBe(1);
    expect(week.buckets).toHaveLength(7);
    expect(week.buckets[0]).toEqual({
      start: new Date(2026, 9, 8).toISOString(),
      end: new Date(2026, 9, 9).toISOString(),
    });
    expect(week.buckets[6]).toEqual({
      start: new Date(2026, 9, 14).toISOString(),
      end: new Date(2026, 9, 15).toISOString(),
    });
    expect(week.previousFrom).toBe(new Date(2026, 9, 1).toISOString());
    expect(await values("tasks_completed", 1)).toEqual({
      unit: "count",
      values: [1, 0, 0, 0, 0, 0, 2],
      total: 3,
      previousTotal: 1,
    });
    expect((await stats(4)).bucket).toBe("week");
  });

  it("leaves epics, closed duplicates and won't-dos out of throughput", async () => {
    const { s, alpha, clock, task, finish, values } = setup();
    clock(at(12, 9));
    const epic = s.tasks.create({ projectId: alpha.id, title: "Epic", kind: "epic" });
    const child = s.tasks.create({ projectId: alpha.id, title: "Child", plan, epicId: epic.id });
    const dup = task(alpha.id, "Dup");
    const real = task(alpha.id, "Real");
    clock(at(13, 9));
    finish(child.id);
    s.tasks.close(dup.id, { resolution: "wont_do" }, "agent");
    finish(real.id);
    expect((await values("tasks_created")).total).toBe(3);
    expect((await values("tasks_completed")).total).toBe(2);
  });

  it("takes the median cycle time, from the first move to In Progress and from creation", async () => {
    const { s, alpha, clock, task, finish, values } = setup();
    clock(at(12, 9));
    const slow = task(alpha.id, "Slow");
    const quick = task(alpha.id, "Quick");
    clock(at(12, 10));
    s.tasks.move(slow.id, { status: "in_progress" }, "agent");
    clock(at(12, 11));
    finish(quick.id);
    clock(at(12, 14));
    finish(slow.id);

    expect(await values("cycle_time.in_progress_to_done")).toMatchObject({ unit: "ms", total: 4 * HOUR });
    expect((await values("cycle_time.in_progress_to_done")).values).toEqual([null, null, null, 4 * HOUR]);
    // Five hours and two: the median is their middle.
    expect((await values("cycle_time.created_to_done")).total).toBe(3.5 * HOUR);
  });

  it("measures a reopened task's cycle time from its last start", async () => {
    const { s, alpha, clock, task, finish, values } = setup();
    clock(at(12, 9));
    const t = task(alpha.id, "Reopened");
    s.tasks.move(t.id, { status: "in_progress" }, "agent");
    clock(at(12, 10));
    finish(t.id);
    clock(at(13, 9));
    s.tasks.move(t.id, { status: "in_progress" }, "agent");
    clock(at(13, 12));
    finish(t.id);

    expect((await values("tasks_completed")).total).toBe(1);
    expect((await values("cycle_time.in_progress_to_done")).total).toBe(3 * HOUR);
  });

  it("counts review rounds, rounds per finished task and findings by severity", async () => {
    const { s, alpha, clock, task, finish, values } = setup();
    clock(at(12, 9));
    const t = task(alpha.id, "Reviewed");
    const untouched = task(alpha.id, "Untouched");
    s.tasks.move(t.id, { status: "review" }, "agent");
    s.reviews.openRound(t.id, { trigger: "manual", actor: "agent" });
    s.reviews.submit(
      t.id,
      {
        findings: [
          { severity: "major", title: "a" },
          { severity: "major", title: "b" },
          { severity: "nit", title: "c" },
        ],
      },
      "reviewer",
    );
    clock(at(13, 9));
    finish(t.id);
    finish(untouched.id);

    expect((await values("review_rounds")).total).toBe(1);
    expect(await values("review_findings.major")).toMatchObject({ total: 2, values: [0, 0, 0, 2] });
    expect((await values("review_findings.nit")).total).toBe(1);
    expect((await values("review_findings.blocking")).total).toBe(0);
    // One finished task had a round and one had none.
    expect(await values("review_rounds_per_task")).toMatchObject({ unit: "ratio", total: 0.5 });
  });

  it("counts PRs merged by when the merge was seen, once per PR", async () => {
    const { db, s, alpha, beta, clock, task, values } = setup();
    const repos = createRepos(db);
    const a = task(alpha.id, "A");
    const b = task(beta.id, "B");
    const merged = (taskId: string, url: string, when: Date) => {
      const link = s.links.add(taskId, { value: url, kind: "pr" }, "agent");
      repos.links.setPrChanges(link.id, { merged: when.toISOString() });
    };
    merged(a.id, "https://github.com/acme/app/pull/1", at(13, 10));
    merged(b.id, "https://github.com/acme/app/pull/2", at(8, 10)); // the week before
    merged(b.id, "https://github.com/acme/app/pull/3", at(1, 10, 8)); // the previous period
    // The same PR on a second task is one PR.
    merged(b.id, "https://github.com/acme/app/pull/1", at(13, 10));
    clock(at(14, 12));

    expect(await values("prs_merged")).toEqual({ unit: "count", values: [0, 0, 1, 1], total: 2, previousTotal: 1 });
    expect((await values("prs_merged", 4, alpha.id)).total).toBe(1);
    // Beta has the PR it shares with alpha as well as its own.
    expect((await values("prs_merged", 4, beta.id)).total).toBe(2);
  });

  it("counts agent sessions once each, by when they were first linked", async () => {
    const { s, alpha, clock, task, values } = setup();
    const a = task(alpha.id, "A");
    const b = task(alpha.id, "B");
    const session = (sessionId: string) => ({
      agentSession: { harness: "claude-code" as const, sessionId, cwd: "/w" },
    });
    const one = "709f26ed-ce2f-4449-b7eb-3bb01f89f268";
    const two = "809f26ed-ce2f-4449-b7eb-3bb01f89f268";
    clock(at(8, 9));
    s.links.add(a.id, session(one), "claude-code");
    clock(at(13, 9));
    s.links.add(b.id, session(one), "claude-code");
    s.links.add(b.id, session(two), "claude-code");

    expect(await values("agent_sessions_started")).toMatchObject({ values: [0, 0, 1, 1], total: 2 });
  });

  it("counts Autopilot runs per automation and status, retries and cost", async () => {
    const { s, alpha, clock, task, values } = setup();
    const t = task(alpha.id, "Work");
    clock(at(13, 9));
    const run = (key: string, status: "succeeded" | "failed", costUsd?: number) => {
      const recorded = s.autopilot.record({
        automation: "auto_archive",
        candidate: { dedupeKey: key, summary: "do it", projectId: alpha.id, taskId: t.id },
        dryRun: false,
      })!;
      s.autopilot.start(recorded.id);
      s.autopilot.finish(recorded.id, { status, ...(costUsd ? { costUsd } : {}) });
    };
    // Runs are ordered by when they finished, and a tie falls to a random id, so each gets its own minute.
    run("1", "failed", 0.25);
    clock(at(13, 10));
    run("2", "succeeded", 0.5);
    clock(at(13, 11));
    run("3", "succeeded");

    expect(await values("autopilot.runs")).toMatchObject({ values: [0, 0, 0, 3], total: 3 });
    expect((await values("autopilot.runs.auto_archive.succeeded")).total).toBe(2);
    expect((await values("autopilot.runs.auto_archive.failed")).total).toBe(1);
    // Only the run right after the failed one retries it.
    expect((await values("autopilot.retries")).total).toBe(1);
    expect(await values("autopilot.cost_usd")).toMatchObject({ unit: "usd", total: 0.75 });
  });

  it("counts blocked and skipped steps, and attention requests, in the week they happened", async () => {
    const { s, alpha, beta, clock, values } = setup();
    const withSteps = (projectId: string, n: number) =>
      s.tasks.create({
        projectId,
        title: "Steps",
        plan: { phases: [{ title: "Build", steps: Array.from({ length: n }, (_, i) => ({ title: `s${i}` })) }] },
      });
    const stepsOf = (task: { phases: { steps: { id: string }[] }[] }) => task.phases.flatMap((p) => p.steps);
    const a = withSteps(alpha.id, 3);
    const b = withSteps(beta.id, 1);
    const [one, two, three] = stepsOf(a);
    clock(at(8, 9));
    s.plans.updateStep(one!.id, { status: "blocked" }, "agent");
    clock(at(13, 9));
    s.plans.updateStep(two!.id, { status: "skipped" }, "agent");
    s.plans.updateStep(three!.id, { status: "blocked" }, "agent");
    // A note on a step, or the same status again, isn't a new mark.
    s.plans.updateStep(three!.id, { notes: "waiting on the user" }, "agent");
    s.plans.updateStep(stepsOf(b)[0]!.id, { status: "blocked" }, "agent");
    s.attention.request(a.id, "Need a decision", "agent");
    clock(at(14, 9));
    s.attention.request(b.id, "Look at this", "agent");

    expect(await values("friction.steps_blocked")).toMatchObject({ values: [0, 0, 1, 2], total: 3, previousTotal: 0 });
    expect(await values("friction.steps_skipped")).toMatchObject({ values: [0, 0, 0, 1], total: 1 });
    expect(await values("friction.attention_requests")).toMatchObject({ values: [0, 0, 0, 2], total: 2 });
    expect((await values("friction.steps_blocked", 4, alpha.id)).total).toBe(2);
    expect((await values("friction.attention_requests", 4, beta.id)).total).toBe(1);
  });

  it("counts flags, stalls and runs cut short by a restart, naming a stall once per task, kind and week", async () => {
    const { s, alpha, beta, clock, task, values } = setup();
    const t = task(alpha.id, "Work");
    const other = task(beta.id, "Other");
    let n = 0;
    const run = (automation: string, taskId: string, projectId: string, result: object, hour = 9, day = 13) => {
      clock(at(day, hour));
      const recorded = s.autopilot.record({
        automation,
        candidate: { dedupeKey: String(n++), summary: "run", projectId, taskId },
        dryRun: false,
      })!;
      s.autopilot.start(recorded.id);
      s.autopilot.finish(recorded.id, result);
    };
    // The same task found stale twice in a week is one stall; found waiting too, a second kind.
    run("unstick", t.id, alpha.id, { summary: `${UNSTICK_STALE_PREFIX} 26h` }, 9, 8);
    run("unstick", t.id, alpha.id, { summary: `${UNSTICK_STALE_PREFIX} 30h` }, 9);
    run("unstick", t.id, alpha.id, { summary: `${UNSTICK_STALE_PREFIX} 31h` }, 10);
    run("unstick", t.id, alpha.id, { summary: "Waiting on input" }, 11);
    // A run that failed isn't a stall, and flagging is separate from failing.
    run("unstick", other.id, beta.id, { status: "failed", error: "boom", needsAttention: true }, 12);
    run("auto_archive", t.id, alpha.id, { needsAttention: true }, 13);
    // The inbox's thread-waiting notices count too, once per task and week, even when Unstick found the same.
    clock(at(14, 9));
    s.notifications.notify({
      kind: "thread_waiting",
      taskId: t.id,
      title: "Waiting",
      body: "Waiting",
      dedupeKey: "w1",
    });
    s.notifications.notify({
      kind: "thread_waiting",
      taskId: other.id,
      title: "Waiting",
      body: "Waiting",
      dedupeKey: "w2",
    });
    // The reminders that replaced Unstick are stalls too: a quiet task is stale, a waited thread is waiting, each once
    // per task and week (this one's task already stalled waiting above).
    s.notifications.notify({ kind: "task_quiet", taskId: other.id, title: "Quiet", body: "Quiet", dedupeKey: "q1" });
    s.notifications.notify({ kind: "thread_waited", taskId: t.id, title: "Waited", body: "Waited", dedupeKey: "w3" });
    // A run still going when the board restarted: recover() flags it too, but it counts as a restart only.
    clock(at(14, 10));
    const stranded = s.autopilot.record({
      automation: "auto_archive",
      candidate: { dedupeKey: "stranded", summary: "run", projectId: alpha.id, taskId: t.id },
      dryRun: false,
    })!;
    s.autopilot.start(stranded.id);
    clock(at(14, 11));
    expect(s.autopilot.recover().ended).toBe(1);

    expect(await values("friction.stalls.stale")).toMatchObject({ values: [0, 0, 1, 2], total: 3 });
    expect(await values("friction.stalls.waiting")).toMatchObject({ values: [0, 0, 0, 2], total: 2 });
    expect(await values("friction.autopilot_flags")).toMatchObject({ values: [0, 0, 0, 2], total: 2 });
    expect(await values("friction.runs_restarted")).toMatchObject({ values: [0, 0, 0, 1], total: 1 });
    expect((await values("friction.stalls.stale", 4, beta.id)).total).toBe(1);
    expect((await values("friction.stalls.waiting", 4, beta.id)).total).toBe(1);
    expect((await values("friction.autopilot_flags", 4, beta.id)).total).toBe(1);
    expect((await values("friction.runs_restarted", 4, beta.id)).total).toBe(0);
  });

  it("splits finished tasks by label and suggested tier, and sessions by harness, with the previous period beside", async () => {
    const { s, alpha, beta, clock, finish, stats } = setup();
    const make = (projectId: string, labels: string[], tier?: "light" | "deep") =>
      s.tasks.create({
        projectId,
        title: "T",
        plan: { ...plan, ...(tier ? { suggestedModel: { tier } } : {}) },
        labels,
      });
    // Last period, then this one.
    clock(at(10, 9, 8));
    finish(make(alpha.id, ["ui"], "light").id);
    clock(at(13, 9));
    finish(make(alpha.id, ["ui", "backend"], "deep").id);
    finish(make(alpha.id, ["backend"], "deep").id);
    finish(make(beta.id, []).id);
    // Not finished, so not counted.
    make(alpha.id, ["ui"], "light");
    const linkTask = make(alpha.id, []);
    const session = (harness: "claude-code" | "copilot-cli", sessionId: string) => ({
      agentSession: { harness, sessionId, cwd: "/w" },
    });
    s.links.add(linkTask.id, session("claude-code", "709f26ed-ce2f-4449-b7eb-3bb01f89f268"), "agent");
    s.links.add(linkTask.id, session("claude-code", "709f26ed-ce2f-4449-b7eb-3bb01f89f268"), "agent");
    s.links.add(linkTask.id, session("copilot-cli", "copilot-1"), "agent");
    s.links.add(linkTask.id, { t3Thread: { environmentId: "env", threadId: "th-1" } }, "agent");
    s.links.add(linkTask.id, { t3Thread: { environmentId: "env", threadId: "th-1" } }, "agent");

    // The same sessions are behind the weekly series and the breakdown, less the T3 thread.
    expect((await stats(4)).series.agent_sessions_started!.total).toBe(2);

    const { breakdowns } = await stats(4);
    expect(breakdowns.completed_by_label).toEqual({
      unit: "count",
      items: [
        { key: "backend", total: 2, previousTotal: 0 },
        { key: "ui", total: 1, previousTotal: 1 },
        { key: null, total: 1, previousTotal: 0 },
      ],
    });
    expect(breakdowns.completed_by_tier!.items).toEqual([
      { key: "deep", total: 2, previousTotal: 0 },
      { key: null, total: 1, previousTotal: 0 },
      { key: "light", total: 0, previousTotal: 1 },
    ]);
    expect(breakdowns.sessions_by_harness!.items).toEqual([
      { key: "claude-code", total: 1, previousTotal: 0 },
      { key: "copilot-cli", total: 1, previousTotal: 0 },
      { key: "t3_thread", total: 1, previousTotal: 0 },
    ]);
    expect((await stats(4, beta.id)).breakdowns.completed_by_label!.items).toEqual([
      { key: null, total: 1, previousTotal: 0 },
    ]);
    expect((await stats(4, beta.id)).breakdowns.sessions_by_harness!.items).toEqual([]);
  });

  it("averages and takes the median of the time spent in each status, in the week the stay ended", async () => {
    const { s, alpha, clock, task, finish, values } = setup();
    clock(at(12, 9));
    const a = task(alpha.id, "A");
    const b = task(alpha.id, "B");
    clock(at(12, 10));
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    clock(at(12, 11));
    s.tasks.move(b.id, { status: "in_progress" }, "agent");
    clock(at(12, 13));
    s.tasks.move(a.id, { status: "review" }, "agent");
    clock(at(12, 14));
    finish(a.id);

    // A waited one hour in Planned and B two; the stays ended in this week.
    expect(await values("time_in_status.planned.average")).toEqual({
      unit: "ms",
      values: [null, null, null, 1.5 * HOUR],
      total: 1.5 * HOUR,
      previousTotal: null,
    });
    expect((await values("time_in_status.planned.median")).total).toBe(1.5 * HOUR);
    expect((await values("time_in_status.in_progress.median")).total).toBe(3 * HOUR);
    expect((await values("time_in_status.review.average")).total).toBe(HOUR);
    // B is still in progress and nothing has left Backlog: neither has a finished stay.
    expect((await values("time_in_status.backlog.average")).total).toBeNull();
  });

  it("uses the median, not the mean, for the median series", async () => {
    const { s, alpha, clock, task, values } = setup();
    clock(at(12, 9));
    const ids = [task(alpha.id, "A"), task(alpha.id, "B"), task(alpha.id, "C")].map((t) => t.id);
    // Stays of 1h, 2h and 9h in Planned.
    for (const [i, hours] of [1, 2, 9].entries()) {
      clock(at(12, 9 + hours));
      s.tasks.move(ids[i]!, { status: "in_progress" }, "agent");
    }
    expect((await values("time_in_status.planned.median")).total).toBe(2 * HOUR);
    expect((await values("time_in_status.planned.average")).total).toBe(4 * HOUR);
  });

  it("counts the open tasks in each status as of every week's end, and as of now for the current week", async () => {
    const { s, alpha, clock, task, values } = setup();
    clock(at(5, 9));
    task(alpha.id, "A");
    const b = task(alpha.id, "B");
    const done = task(alpha.id, "Done");
    const archived = task(alpha.id, "Archived");
    s.tasks.create({ projectId: alpha.id, title: "Epic", kind: "epic" });
    clock(at(6, 9));
    s.tasks.move(done.id, { status: "done" }, "agent");
    clock(at(7, 9));
    s.tasks.move(b.id, { status: "in_progress" }, "agent");
    clock(at(13, 9));
    s.tasks.update(archived.id, { archived: true }, "user");
    task(alpha.id, "C");
    clock(at(14, 12));

    // As of Sep 28, Oct 5 (nothing yet), Oct 12 (the archived one still open) and now (Wed Oct 14).
    expect(await values("open_tasks.planned")).toEqual({
      unit: "count",
      values: [0, 0, 2, 2],
      total: 2,
      previousTotal: 0,
    });
    expect(await values("open_tasks.in_progress")).toMatchObject({ values: [0, 0, 1, 1], total: 1 });
    expect((await values("open_tasks.review")).values).toEqual([0, 0, 0, 0]);
  });

  it("compares the open tasks with where the previous period ended", async () => {
    const { clock, task, alpha, values } = setup();
    clock(at(1, 9, 8)); // 2026-09-01, before the 4 weeks shown and inside the 4 before them
    task(alpha.id, "Old");
    clock(at(14, 12));
    expect(await values("open_tasks.planned")).toMatchObject({ total: 1, previousTotal: 1 });
  });

  it("takes how long merged PRs were open, and Autopilot's rounds and attempts on them", async () => {
    const { db, s, alpha, clock, task, values } = setup();
    const repos = createRepos(db);
    const t = task(alpha.id, "Work");
    const link = (url: string, linked: Date, merged: Date) => {
      clock(linked);
      const l = s.links.add(t.id, { value: url, kind: "pr" }, "agent");
      repos.links.setPrChanges(l.id, { merged: merged.toISOString() });
      return l;
    };
    const first = link("https://github.com/acme/app/pull/1", at(8, 10), at(13, 10));
    link("https://github.com/acme/app/pull/2", at(13, 8), at(13, 10));
    link("https://github.com/acme/app/pull/3", at(13, 9), at(13, 10));
    let minute = 0;
    const run = (
      automation: string,
      key: string,
      extra: { status?: "succeeded" | "skipped"; output?: Record<string, unknown> } = {},
    ) => {
      clock(new Date(2026, 9, 13, 12, ++minute));
      const recorded = s.autopilot.record({
        automation,
        candidate: { dedupeKey: key, summary: "do it", projectId: alpha.id, taskId: t.id },
        dryRun: false,
      })!;
      s.autopilot.start(recorded.id);
      s.autopilot.finish(recorded.id, {
        status: extra.status ?? "succeeded",
        ...(extra.output ? { output: extra.output } : {}),
      });
    };
    const review = (round: number, handoff: "fix" | "gave_up") => ({
      kind: "pr_review",
      linkId: first.id,
      prUrl: first.url,
      headOid: "h",
      round,
      maxRounds: 2,
      reviewUrl: "r",
      reviewId: null,
      counts: { blocking: 0, major: 1, minor: 0, nit: 0 },
      fyi: 0,
      threshold: "minor",
      actionable: 1,
      handoff,
    });
    run("review_prs", `review:pr:${first.id}:a`, { output: review(1, "fix") });
    run("review_prs", `review:pr:${first.id}:b`, { output: review(2, "gave_up") });
    run("fix_prs", `fix:pr:${first.id}:a:checks@a`);
    run("fix_prs", `fix:pr:${first.id}:b:conflict@b`); // conflict-only attempts count too
    run("fix_prs", `fix:pr:${first.id}:c:checks@c`, { status: "skipped" }); // did nothing
    run("fix_prs", `fix:gave_up:${first.id}`);
    clock(at(14, 12));

    // Open for five days, two hours and one hour: the median is the middle one.
    expect(await values("pr_open_to_merged")).toEqual({
      unit: "ms",
      values: [null, null, null, 2 * HOUR],
      total: 2 * HOUR,
      previousTotal: null,
    });
    // Three PRs: the first went two review rounds and two fix attempts, the others none.
    expect(await values("autopilot.pr_review_rounds_per_pr")).toMatchObject({ unit: "ratio", total: 2 / 3 });
    expect(await values("autopilot.fix_attempts_per_pr")).toMatchObject({ unit: "ratio", total: 2 / 3 });
    expect(await values("autopilot.gave_up")).toMatchObject({ values: [0, 0, 0, 2], total: 2 });
    expect((await values("autopilot.gave_up.review_prs")).total).toBe(1);
    expect((await values("autopilot.gave_up.fix_prs")).total).toBe(1);
  });

  it("counts a PR linked to two tasks once, open from its first link, with Autopilot's work on both", async () => {
    const { db, s, alpha, clock, task, values } = setup();
    const repos = createRepos(db);
    const url = "https://github.com/acme/app/pull/9";
    const [a, b] = [task(alpha.id, "A"), task(alpha.id, "B")];
    clock(at(8, 10));
    const first = s.links.add(a.id, { value: url, kind: "pr" }, "agent");
    clock(at(12, 10));
    const second = s.links.add(b.id, { value: url, kind: "pr" }, "agent");
    for (const l of [first, second]) repos.links.setPrChanges(l.id, { merged: at(13, 10).toISOString() });
    let minute = 0;
    const run = (taskId: string, automation: string, key: string, output?: Record<string, unknown>) => {
      clock(new Date(2026, 9, 13, 12, ++minute));
      const recorded = s.autopilot.record({
        automation,
        candidate: { dedupeKey: key, summary: "do it", projectId: alpha.id, taskId },
        dryRun: false,
      })!;
      s.autopilot.start(recorded.id);
      s.autopilot.finish(recorded.id, { status: "succeeded", ...(output ? { output } : {}) });
    };
    const review = (linkId: string, round: number) => ({
      kind: "pr_review",
      linkId,
      prUrl: url,
      headOid: "h",
      round,
      maxRounds: 3,
      reviewUrl: "r",
      reviewId: null,
      counts: { blocking: 0, major: 0, minor: 0, nit: 0 },
      fyi: 0,
      threshold: "minor",
      actionable: 0,
      handoff: "clean",
    });
    run(a.id, "review_prs", `review:pr:${first.id}:a`, review(first.id, 1));
    run(a.id, "review_prs", `review:pr:${first.id}:b`, review(first.id, 2));
    run(b.id, "review_prs", `review:pr:${second.id}:a`, review(second.id, 1));
    run(a.id, "fix_prs", `fix:pr:${first.id}:a:checks@a`);
    run(b.id, "fix_prs", `fix:pr:${second.id}:a:checks@a`);
    clock(at(14, 12));

    expect((await values("prs_merged")).total).toBe(1);
    // Open from the first link (Oct 8 10:00) to the merge (Oct 13 10:00).
    expect((await values("pr_open_to_merged")).total).toBe(5 * 24 * HOUR);
    // Two reviews of one link and one of the other; one fix attempt on each.
    expect((await values("autopilot.pr_review_rounds_per_pr")).total).toBe(3);
    expect((await values("autopilot.fix_attempts_per_pr")).total).toBe(2);
  });

  it("limits the flow series to one project", async () => {
    const { clock, task, alpha, beta, s, values } = setup();
    clock(at(12, 9));
    const a = task(alpha.id, "A");
    task(beta.id, "B");
    clock(at(12, 11));
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    clock(at(14, 12));

    expect((await values("time_in_status.planned.average", 4, alpha.id)).total).toBe(2 * HOUR);
    expect((await values("time_in_status.planned.average", 4, beta.id)).total).toBeNull();
    expect((await values("open_tasks.planned", 4, beta.id)).total).toBe(1);
    expect((await values("open_tasks.planned")).total).toBe(1);
  });

  it("limits everything to one project when asked, and rejects an unknown one", async () => {
    const { s, alpha, beta, clock, task, finish, stats, values } = setup();
    clock(at(12, 9));
    const a = task(alpha.id, "In alpha");
    task(beta.id, "In beta");
    finish(a.id);

    expect((await values("tasks_created")).total).toBe(2);
    expect((await values("tasks_created", 4, alpha.id)).total).toBe(1);
    expect((await values("tasks_completed", 4, beta.id)).total).toBe(0);
    expect((await stats(4, alpha.id)).projects).toEqual([{ id: alpha.id, title: "Alpha" }]);
    await expect(s.stats.weekly(4, ["nope"])).rejects.toThrow(/not found/i);
  });

  it("covers a subset of the projects, in the order asked for, and a 404 for any unknown one", async () => {
    const { s, alpha, beta, clock, task, finish } = setup();
    const gamma = s.projects.create({ title: "Gamma", workspaceRoot: "/work/gamma" });
    clock(at(12, 9));
    const a = task(alpha.id, "In alpha");
    const b = task(beta.id, "In beta");
    task(gamma.id, "In gamma");
    finish(a.id);
    finish(b.id);

    const both = await s.stats.weekly(4, [beta.id, alpha.id]);
    expect(both.projects).toEqual([
      { id: beta.id, title: "Beta" },
      { id: alpha.id, title: "Alpha" },
    ]);
    expect(both.series.tasks_created!.total).toBe(2);
    expect(both.series.tasks_completed!.total).toBe(2);
    expect(both.series["open_tasks.backlog"]!.total).toBe(0);
    expect((await s.stats.weekly(4)).series.tasks_created!.total).toBe(3);
    await expect(s.stats.weekly(4, [alpha.id, "nope"])).rejects.toThrow(/not found/i);
  });
});

describe("stats.weekly commits", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "stats-commits-"));
    dirs.push(dir);
    return dir;
  };
  const run = (cwd: string, env: Record<string, string>, ...args: string[]) => {
    Object.assign(process.env, env);
    try {
      return git(
        cwd,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      );
    } finally {
      for (const key of Object.keys(env)) delete process.env[key];
    }
  };
  /** A repository on `main` with a commit at each time given (local times), the first of which is the root. */
  const repoWith = (...times: Date[]) => {
    const dir = tempDir();
    git(dir, "init", "--quiet", "-b", "main");
    times.forEach((when, i) => commit(dir, `c${i}.txt`, when));
    return dir;
  };
  const commit = (dir: string, file: string, when: Date) => {
    writeFileSync(join(dir, file), file);
    git(dir, "add", file);
    const stamp = { GIT_COMMITTER_DATE: when.toISOString(), GIT_AUTHOR_DATE: when.toISOString() };
    run(dir, stamp, "commit", "--quiet", "-m", file);
  };

  function setupCommits(options: { runGit?: RunGit } = {}) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(14, 12));
    const h = createTestHarness(options.runGit ? { integrations: { runGit: options.runGit } } : {});
    return { ...h, s: h.services };
  }

  it("counts commits on the default branch in the week they landed, leaving merges and older history out", async () => {
    const dir = repoWith(at(1, 9, 7), at(1, 9, 8)); // 2026-08-01 is before the two periods; 09-01 is in the previous one
    commit(dir, "late.txt", at(13, 10)); // current week
    git(dir, "checkout", "--quiet", "-b", "topic");
    commit(dir, "topic.txt", at(8, 10)); // the week before
    git(dir, "checkout", "--quiet", "main");
    run(
      dir,
      { GIT_COMMITTER_DATE: at(8, 11).toISOString() },
      "merge",
      "--quiet",
      "--no-ff",
      "topic",
      "-m",
      "merge topic",
    );
    git(dir, "checkout", "--quiet", "-b", "unmerged");
    commit(dir, "unmerged.txt", at(12, 10)); // on a branch that never landed
    git(dir, "checkout", "--quiet", "main");
    const { s } = setupCommits();
    s.projects.create({ title: "Alpha", workspaceRoot: dir });

    const res = await s.stats.weekly(4);
    expect(res.series.commits).toEqual({ unit: "count", values: [0, 0, 1, 1], total: 2, previousTotal: 1 });
    expect(res.notes).toEqual([]);
  });

  it("sums the projects, or reads just the one asked for, and skips a project without a folder", async () => {
    const one = repoWith(at(13, 10));
    const two = repoWith(at(13, 11), at(8, 11));
    const { s } = setupCommits();
    const alpha = s.projects.create({ title: "Alpha", workspaceRoot: one });
    s.projects.create({ title: "Beta", workspaceRoot: two });
    s.projects.create({ title: "Gamma" });
    const gamma = s.projects.list().find((p) => p.title === "Gamma")!;

    const all = await s.stats.weekly(4);
    expect(all.series.commits!.total).toBe(3);
    expect(all.notes).toEqual([]);
    expect((await s.stats.weekly(4, [alpha.id])).series.commits!.total).toBe(1);
    const none = await s.stats.weekly(4, [gamma.id]);
    expect(none.series.commits!.total).toBe(0);
    expect(none.notes).toEqual(["Gamma has no folder, so its commits aren't counted"]);
  });

  it("counts a repository's commits once when several projects point at it", async () => {
    const dir = repoWith(at(13, 10), at(8, 10));
    mkdirSync(join(dir, "sub"));
    const { s } = setupCommits();
    s.projects.create({ title: "Whole", workspaceRoot: dir });
    s.projects.create({ title: "Sub", workspaceRoot: join(dir, "sub") });

    expect((await s.stats.weekly(4)).series.commits!.total).toBe(2);
  });

  it("gives an empty series and a note for a folder that is missing or isn't a repository", async () => {
    const good = repoWith(at(13, 10));
    const plain = tempDir();
    const { s } = setupCommits();
    s.projects.create({ title: "Good", workspaceRoot: good });
    s.projects.create({ title: "Plain", workspaceRoot: plain });
    s.projects.create({ title: "Gone", workspaceRoot: join(plain, "missing") });

    const res = await s.stats.weekly(4);
    expect(res.series.commits!.total).toBe(1);
    expect(res.notes).toHaveLength(2);
    expect(res.notes.join("\n")).toMatch(/Plain weren't counted: .* isn't a git repository/);
    expect(res.notes.join("\n")).toMatch(/Gone weren't counted: the folder .* doesn't exist/);
  });

  it("gives a note when the repository has no default branch to read", async () => {
    const dir = tempDir();
    git(dir, "init", "--quiet", "-b", "trunk");
    commit(dir, "a.txt", at(13, 10));
    const { s } = setupCommits();
    s.projects.create({ title: "Trunk", workspaceRoot: dir });

    const res = await s.stats.weekly(4);
    expect(res.series.commits!.total).toBe(0);
    expect(res.notes[0]).toMatch(/Trunk weren't counted: can't tell .* default branch/);
  });

  it("reads origin's copy of the default branch when the checkout has one, else the local branch", async () => {
    const ahead = repoWith(at(8, 10), at(13, 10)); // the local main has a commit origin's doesn't
    git(ahead, "update-ref", "refs/remotes/origin/main", "HEAD~1");
    git(ahead, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const dangling = repoWith(at(8, 10), at(13, 10)); // origin's HEAD names a branch that isn't there
    git(dangling, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const { s } = setupCommits();
    const first = s.projects.create({ title: "Ahead", workspaceRoot: ahead });
    const second = s.projects.create({ title: "Dangling", workspaceRoot: dangling });

    expect((await s.stats.weekly(4, [first.id])).series.commits).toMatchObject({ values: [0, 0, 1, 0], total: 1 });
    const res = await s.stats.weekly(4, [second.id]);
    expect(res.series.commits!.total).toBe(2);
    expect(res.notes).toEqual([]);
  });

  it("asks again after thirty seconds when a read failed", async () => {
    const dir = tempDir();
    const { s } = setupCommits();
    const project = s.projects.create({ title: "Late", workspaceRoot: dir });
    expect((await s.stats.weekly(4, [project.id])).notes).toHaveLength(1);

    git(dir, "init", "--quiet", "-b", "main");
    commit(dir, "a.txt", at(13, 10));
    expect((await s.stats.weekly(4, [project.id])).notes).toHaveLength(1);
    vi.setSystemTime(new Date(at(14, 12).getTime() + 31_000));
    const res = await s.stats.weekly(4, [project.id]);
    expect(res.notes).toEqual([]);
    expect(res.series.commits!.total).toBe(1);
  });

  it("reads git once per project and period for ten minutes", async () => {
    const dir = repoWith(at(13, 10));
    const logs: string[][] = [];
    const { s } = setupCommits({
      runGit: (args, cwd) => {
        if (args[0] === "log") logs.push(args);
        return defaultRunGit(args, cwd);
      },
    });
    s.projects.create({ title: "Alpha", workspaceRoot: dir });

    await s.stats.weekly(4);
    await s.stats.weekly(4);
    expect(logs).toHaveLength(1);
    await s.stats.weekly(12);
    expect(logs).toHaveLength(2);
    vi.setSystemTime(new Date(at(14, 12).getTime() + 11 * 60_000));
    expect((await s.stats.weekly(4)).series.commits!.total).toBe(1);
    expect(logs).toHaveLength(3);
  });
});

describe("token usage", () => {
  const SESSION = "709f26ed-ce2f-4449-b7eb-3bb01f89f268";
  const tokens = (over: Partial<TokenUsage>): TokenUsage => ({ ...EMPTY_TOKEN_USAGE, ...over });

  it("counts an automation's runs as Autopilot overhead, and the board's own runs apart", async () => {
    const { values, db } = setup();
    const run = (sessionId: string, purpose: string, reportedCostUsd: number) => ({
      harness: "claude-code" as const,
      sessionId,
      sourceFile: "",
      source: "run_output" as const,
      taskId: null,
      purpose,
      reportedCostUsd,
      day: "2026-10-13",
      model: "claude-sonnet-5-5",
      tokens: tokens({ input: 10 }),
    });
    createRepos(db).sessionUsage.add([run("run-1", "improve", 0.75), run("run-2", "import", 0.25)]);
    expect(await values("cost_usd.autopilot")).toMatchObject({ total: 0.75 });
    expect(await values("cost_usd.estimated")).toMatchObject({ total: 1 });
  });

  it("counts each session once, under the task that linked it first, with board runs and unpriced tokens apart", async () => {
    const { s, alpha, beta, task, stats, values, db, clock } = setup();
    const a = task(alpha.id, "A");
    const b = task(beta.id, "B");
    const link = { agentSession: { harness: "claude-code" as const, sessionId: SESSION, cwd: "/w" } };
    s.links.add(a.id, link, "agent");
    clock(at(14, 13));
    s.links.add(b.id, link, "agent");
    const usage = createRepos(db).sessionUsage;
    const row = { sourceFile: "f", purpose: null, taskId: null, reportedCostUsd: null, source: "transcript" as const };
    usage.add([
      // 1M input ($3) and 3M cache reads ($0.90) on Sonnet 4.6 this week; 1M input in the previous period.
      {
        ...row,
        harness: "claude-code",
        sessionId: SESSION,
        day: "2026-10-13",
        model: "claude-sonnet-4-6",
        tokens: tokens({ input: 1_000_000, cacheRead: 3_000_000 }),
      },
      {
        ...row,
        harness: "claude-code",
        sessionId: SESSION,
        day: "2026-09-10",
        model: "claude-sonnet-4-6",
        tokens: tokens({ input: 1_000_000 }),
      },
      // A model with no price.
      {
        ...row,
        harness: "claude-code",
        sessionId: SESSION,
        day: "2026-10-13",
        model: "glm-4.6",
        tokens: tokens({ output: 500 }),
      },
      // The board reviewer on B, with the cost it reported.
      {
        ...row,
        source: "run_output",
        harness: "claude-code",
        sessionId: "run-1",
        sourceFile: "",
        day: "2026-10-12",
        model: "claude-sonnet-5-5",
        taskId: b.id,
        purpose: "review",
        reportedCostUsd: 0.5,
        tokens: tokens({ input: 10 }),
      },
    ]);

    expect(await values("cost_usd.estimated")).toMatchObject({ unit: "usd", total: 4.4, previousTotal: 3 });
    // The board's reviewer is a board run, not Autopilot's: it stays out of Autopilot's overhead.
    expect((await values("cost_usd.autopilot")).total ?? 0).toBe(0);
    expect((await values("tokens.input")).total).toBe(1_000_010);
    expect((await values("tokens.cache_read")).total).toBe(3_000_000);
    expect((await values("tokens.unpriced")).total).toBe(500);

    const { breakdowns } = await stats();
    expect(breakdowns.cost_by_task).toEqual({
      unit: "usd",
      items: [
        { key: String(a.number), total: 3.9, previousTotal: 3 },
        { key: String(b.number), total: 0.5, previousTotal: 0 },
      ],
    });
    expect(breakdowns.cost_by_purpose!.items).toEqual([{ key: "review", total: 0.5, previousTotal: 0 }]);
    expect(breakdowns.cost_by_model!.items.map((i) => i.key)).toEqual(["claude-sonnet-4-6", "claude-sonnet-5-5"]);

    // Beta's stats leave out the session Alpha linked first, and keep the run that was for B.
    expect((await values("cost_usd.estimated", 4, beta.id)).total).toBe(0.5);
  });
});

describe("model comparison", () => {
  const ids = {
    plan: "11111111-1111-4111-8111-111111111111",
    build: "22222222-2222-4222-8222-222222222222",
    reviewer: "33333333-3333-4333-8333-333333333333",
    late: "44444444-4444-4444-8444-444444444444",
    deep: "55555555-5555-4555-8555-555555555555",
  };
  const FIXER = "66666666-6666-4666-8666-666666666666";

  /** A row priced by what it reported, so costs are exact: a session's (no task) or a run's own (with its task). */
  const spent = (sessionId: string, model: string, cost: number, own?: { taskId: string; purpose: string }) => ({
    harness: "claude-code" as const,
    sessionId,
    sourceFile: "",
    source: "run_output" as const,
    taskId: own?.taskId ?? null,
    purpose: own?.purpose ?? null,
    reportedCostUsd: cost,
    day: "2026-10-12",
    model,
    tokens: { ...EMPTY_TOKEN_USAGE, input: 10 },
  });

  function scenario() {
    const h = setup();
    const { s, alpha, beta, clock, finish } = h;
    const repos = createRepos(h.db);
    const session = (taskId: string, sessionId: string) =>
      s.links.add(taskId, { agentSession: { harness: "claude-code", sessionId, cwd: "/w" } }, "agent");
    const move = (taskId: string, status: "in_progress" | "review", when: Date) => {
      clock(when);
      s.tasks.move(taskId, { status }, "agent");
    };
    const run = (
      automation: string,
      taskId: string,
      dedupeKey: string,
      patch: Parameters<typeof s.autopilot.update>[1],
    ) => {
      const r = s.autopilot.record({
        automation,
        candidate: { dedupeKey, summary: "do it", projectId: alpha.id, taskId },
        dryRun: false,
      })!;
      s.autopilot.start(r.id);
      s.autopilot.update(r.id, patch);
      s.autopilot.finish(r.id, { status: "succeeded" });
      return r;
    };

    // A: planned by hand on Opus, built by Autopilot on Sonnet, reviewed, sent back and fixed.
    clock(at(12, 8));
    const a = s.tasks.create({ projectId: alpha.id, title: "A", plan });
    s.tasks.update(a.id, { suggestedModel: { tier: "standard" } }, "user");
    session(a.id, ids.plan);
    clock(at(12, 9));
    // Autopilot links the run's session before the task moves: the run, not the status, says it is the build.
    run("start_planned", a.id, `start:${a.id}`, {
      sessionId: ids.build,
      model: { provider: "claude-code", model: "claude-sonnet-5-5", effort: null, source: "tier" },
    });
    session(a.id, ids.build);
    move(a.id, "in_progress", at(12, 10));
    move(a.id, "review", at(12, 11));
    session(a.id, ids.reviewer);
    s.reviews.openRound(a.id, { trigger: "manual", actor: "agent" });
    s.reviews.submit(
      a.id,
      {
        findings: [
          { severity: "blocking", title: "a" },
          { severity: "minor", title: "b" },
        ],
      },
      "reviewer",
    );
    move(a.id, "in_progress", at(12, 12));
    const pr = s.links.add(a.id, { value: "https://github.com/acme/app/pull/9", kind: "pr" }, "agent");
    run("fix_prs", a.id, `fix:pr:${pr.id}:h:checks@h`, {});
    clock(at(13, 9));
    finish(a.id);

    // B: worked on with no session linked until it was in Review, so nothing says what built it.
    clock(at(12, 8));
    const b = s.tasks.create({ projectId: alpha.id, title: "B", plan });
    s.tasks.update(b.id, { suggestedModel: { tier: "standard" } }, "user");
    move(b.id, "in_progress", at(12, 9));
    move(b.id, "review", at(12, 12));
    clock(at(12, 13));
    session(b.id, ids.late);
    finish(b.id);

    // C, in Beta: built in a session the user linked while it was In Progress.
    clock(at(12, 8));
    const c = s.tasks.create({ projectId: beta.id, title: "C", plan });
    s.tasks.update(c.id, { suggestedModel: { tier: "deep" } }, "user");
    move(c.id, "in_progress", at(12, 9));
    session(c.id, ids.deep);
    clock(at(13, 10));
    finish(c.id);

    repos.sessionUsage.add([
      spent(ids.plan, "claude-opus-5-5", 1),
      // The recorded model names the build even where another model spent more in it.
      spent(ids.build, "claude-opus-5-5", 5),
      spent(ids.build, "claude-sonnet-5-5[1m]", 4),
      spent(ids.reviewer, "gpt-5.6-codex", 2),
      spent("run-review", "claude-opus-5-5", 0.5, { taskId: a.id, purpose: "review" }),
      spent("run-fix", "claude-sonnet-5-5", 1.5, { taskId: a.id, purpose: "fix_prs" }),
      spent("run-import", "claude-haiku-5-5", 0.25, { taskId: a.id, purpose: "import" }),
      spent(ids.late, "claude-opus-5-5", 3),
      spent(ids.deep, "claude-opus-5-5", 6),
    ]);
    clock(at(14, 12));
    return h;
  }

  it("splits each finished task's whole cost by phase and model, grouped by tier and build model", async () => {
    const { stats } = scenario();
    const { models } = await stats();
    expect(models.skipped).toBe(1);
    expect(models.byBuild.map((g) => [g.tier, g.buildModel, g.tasks])).toEqual([
      ["standard", "claude-sonnet-5-5", 1],
      ["deep", "claude-opus-5-5", 1],
    ]);
    const [a] = models.byBuild;
    expect(a).toMatchObject({
      planModel: null,
      medianCostUsd: 14.25,
      inProgressToDoneMs: 23 * HOUR,
      reviewRoundsPerTask: 1,
      seriousFindingsPerTask: 1,
      sentBackShare: 1,
      fixAttemptsPerTask: 1,
    });
    expect(a!.phases).toEqual({
      plan: { meanCostUsd: 1, models: [{ model: "claude-opus-5-5", share: 1 }] },
      build: {
        meanCostUsd: 9,
        models: [
          { model: "claude-opus-5-5", share: 5 / 9 },
          { model: "claude-sonnet-5-5", share: 4 / 9 },
        ],
      },
      review: {
        meanCostUsd: 2.5,
        models: [
          { model: "gpt-5.6-codex", share: 0.8 },
          { model: "claude-opus-5-5", share: 0.2 },
        ],
      },
      fixes: { meanCostUsd: 1.5, models: [{ model: "claude-sonnet-5-5", share: 1 }] },
      other: { meanCostUsd: 0.25, models: [{ model: "claude-haiku-5-5", share: 1 }] },
    });
    expect(models.byPlanAndBuild.map((g) => [g.tier, g.planModel, g.buildModel])).toEqual([
      ["standard", "claude-opus-5-5", "claude-sonnet-5-5"],
      ["deep", null, "claude-opus-5-5"],
    ]);
  });

  it("counts a T3 thread Autopilot started as the build, its own model unrecorded", async () => {
    const { s, alpha, db, clock, finish, stats } = setup();
    const repos = createRepos(db);
    clock(at(12, 8));
    const t = s.tasks.create({ projectId: alpha.id, title: "D", plan });
    // The run's thread is linked while the task is still Planned, and the agent in it links its own session later.
    const thread = s.links.add(t.id, { t3Thread: { environmentId: "env", threadId: "thread-d" } }, "autopilot");
    const r = s.autopilot.record({
      automation: "start_planned",
      candidate: { dedupeKey: `start:${t.id}`, summary: "start", projectId: alpha.id, taskId: t.id },
      dryRun: false,
    })!;
    s.autopilot.start(r.id);
    s.autopilot.update(r.id, {
      runner: "t3",
      threadUrl: thread.url,
      model: { provider: "t3", model: "inherit", effort: null, source: "tier" },
    });
    s.autopilot.finish(r.id, { status: "succeeded" });
    clock(at(12, 9));
    s.tasks.move(t.id, { status: "in_progress" }, "agent");
    s.links.add(t.id, { agentSession: { harness: "claude-code", sessionId: ids.build, cwd: "/w" } }, "agent");
    repos.sessionUsage.setThreadSessions("thread-d", [{ harness: "claude-code", sessionId: ids.build }]);
    repos.sessionUsage.add([spent(ids.build, "claude-sonnet-5-5", 3), spent(ids.build, "claude-haiku-5-5", 1)]);
    clock(at(13, 9));
    finish(t.id);
    clock(at(14, 12));

    const [group] = (await stats()).models.byBuild;
    expect(group).toMatchObject({ tier: null, buildModel: "claude-sonnet-5-5", tasks: 1, medianCostUsd: 4 });
    expect(group!.phases.build.meanCostUsd).toBe(4);
    expect(group!.phases.plan).toEqual({ meanCostUsd: 0, models: [] });
  });

  it("counts a hand-off session linked while Planned as the build, by its label or by the move that followed", async () => {
    const { s, alpha, db, clock, finish, stats } = setup();
    const repos = createRepos(db);
    const built = (title: string, sessionId: string, label: string | undefined, moveAfterMs: number) => {
      clock(at(12, 8));
      const t = s.tasks.create({ projectId: alpha.id, title, plan });
      s.links.add(
        t.id,
        { agentSession: { harness: "claude-code", sessionId, cwd: "/w" }, ...(label ? { label } : {}) },
        "agent",
      );
      clock(new Date(at(12, 8).getTime() + moveAfterMs));
      s.tasks.move(t.id, { status: "in_progress" }, "agent");
      clock(at(13, 9));
      finish(t.id);
    };
    // Started from the hand-off menu, whose agent moved the task an hour later.
    built("Handed off", ids.build, "Implementing #1", HOUR);
    // An agent that linked itself as it picked the task up.
    built("Picked up", ids.deep, undefined, 60_000);
    // A planning session the task waited a day after: still planning, so nothing built it here.
    built("Planned only", ids.plan, undefined, 20 * HOUR);
    // Built in Progress, then reworked in Review by a session that called itself the implementer, and fixed.
    clock(at(12, 8));
    const reworked = s.tasks.create({ projectId: alpha.id, title: "Reworked", plan });
    s.tasks.move(reworked.id, { status: "in_progress" }, "agent");
    s.links.add(reworked.id, { agentSession: { harness: "claude-code", sessionId: ids.late, cwd: "/w" } }, "agent");
    clock(at(12, 10));
    s.tasks.move(reworked.id, { status: "review" }, "agent");
    clock(at(12, 11));
    const rework = (sessionId: string, label: string) =>
      s.links.add(reworked.id, { agentSession: { harness: "claude-code", sessionId, cwd: "/w" }, label }, "agent");
    rework(ids.reviewer, "Implementing #4");
    rework(FIXER, "Fixing the PR of #4");
    clock(at(13, 9));
    finish(reworked.id);
    repos.sessionUsage.add([
      spent(ids.build, "claude-sonnet-5-5", 2),
      spent(ids.deep, "claude-opus-5-5", 3),
      spent(ids.plan, "claude-opus-5-5", 1),
      spent(ids.late, "claude-haiku-5-5", 1),
      spent(ids.reviewer, "claude-haiku-5-5", 0.5),
      spent(FIXER, "claude-haiku-5-5", 0.25),
    ]);
    clock(at(14, 12));

    const { models } = await stats();
    expect(models.byBuild.map((g) => [g.buildModel, g.tasks, g.phases.build.meanCostUsd])).toEqual([
      ["claude-haiku-5-5", 1, 1],
      ["claude-opus-5-5", 1, 3],
      ["claude-sonnet-5-5", 1, 2],
    ]);
    const haiku = models.byBuild[0]!;
    expect([haiku.phases.review.meanCostUsd, haiku.phases.fixes.meanCostUsd]).toEqual([0.5, 0.25]);
    expect(models.skipped).toBe(1);
  });

  it("counts Orchestrate's task sessions by where the task was when they began, and the last build's model", async () => {
    const { s, alpha, db, clock, finish, stats } = setup();
    const repos = createRepos(db);
    clock(at(12, 8));
    const t = s.tasks.create({ projectId: alpha.id, title: "E", plan });
    const run = (automation: string, key: string, patch: Parameters<typeof s.autopilot.update>[1]) => {
      const r = s.autopilot.record({
        automation,
        candidate: { dedupeKey: key, summary: "do it", projectId: alpha.id, taskId: t.id },
        dryRun: false,
      })!;
      s.autopilot.start(r.id);
      s.autopilot.update(r.id, patch);
      s.autopilot.finish(r.id, { status: "succeeded" });
    };
    const model = (name: string) => ({ provider: "claude-code", model: name, effort: null, source: "tier" });
    // Built on Sonnet first, then built again on the tier's default, which recorded no generation.
    run("start_planned", "start:1", { sessionId: ids.plan, model: model("claude-sonnet-5-5") });
    s.tasks.move(t.id, { status: "in_progress" }, "agent");
    run("start_planned", "start:2", { sessionId: ids.build, model: model("inherit") });
    clock(at(12, 10));
    run("task_sessions", "session:1", { sessionId: ids.deep });
    s.links.add(t.id, { agentSession: { harness: "claude-code", sessionId: ids.deep, cwd: "/w" } }, "agent");
    clock(new Date(2026, 9, 12, 10, 30));
    s.tasks.move(t.id, { status: "review" }, "agent");
    clock(at(12, 11));
    run("task_sessions", "session:2", { sessionId: ids.reviewer });
    clock(at(13, 9));
    finish(t.id);
    repos.sessionUsage.add([
      spent(ids.plan, "claude-sonnet-5-5", 1, { taskId: t.id, purpose: "start_planned" }),
      spent(ids.build, "claude-opus-5-5", 4, { taskId: t.id, purpose: "start_planned" }),
      spent(ids.deep, "claude-haiku-5-5", 2),
      spent(ids.reviewer, "claude-haiku-5-5", 0.5, { taskId: t.id, purpose: "task_sessions" }),
    ]);
    clock(at(14, 12));

    const [group] = (await stats()).models.byBuild;
    // The last build recorded no model, so the build phase's top spender names it, not the older Sonnet build.
    expect(group!.buildModel).toBe("claude-opus-5-5");
    expect(group!.phases.build.meanCostUsd).toBe(7);
    expect(group!.phases.review).toEqual({ meanCostUsd: 0.5, models: [{ model: "claude-haiku-5-5", share: 1 }] });
  });

  it("keeps a hand-off thread's work in the build when Fix PRs later nudges the thread", async () => {
    const { s, alpha, db, clock, finish, stats } = setup();
    const repos = createRepos(db);
    clock(at(12, 8));
    const t = s.tasks.create({ projectId: alpha.id, title: "F", plan });
    // Started from the hand-off menu while Planned; its agent moves the task an hour later.
    const thread = s.links.add(
      t.id,
      { t3Thread: { environmentId: "env", threadId: "thread-f" }, label: `Implementing #${t.number}` },
      "user",
    );
    clock(at(12, 9));
    s.tasks.move(t.id, { status: "in_progress" }, "agent");
    const pr = s.links.add(t.id, { value: "https://github.com/acme/app/pull/12", kind: "pr" }, "agent");
    clock(at(12, 12));
    // Fix PRs only messages the thread that exists, and records its URL.
    const fix = s.autopilot.record({
      automation: "fix_prs",
      candidate: { dedupeKey: `fix:pr:${pr.id}:h:checks@h`, summary: "fix", projectId: alpha.id, taskId: t.id },
      dryRun: false,
    })!;
    s.autopilot.start(fix.id);
    s.autopilot.update(fix.id, { runner: "t3", threadUrl: thread.url });
    s.autopilot.finish(fix.id, { status: "succeeded" });
    repos.sessionUsage.setThreadSessions("thread-f", [{ harness: "claude-code", sessionId: ids.build }]);
    repos.sessionUsage.add([spent(ids.build, "claude-sonnet-5-5", 3)]);
    clock(at(13, 9));
    finish(t.id);
    clock(at(14, 12));

    const { models } = await stats();
    expect(models.skipped).toBe(0);
    const [group] = models.byBuild;
    expect(group).toMatchObject({ buildModel: "claude-sonnet-5-5", fixAttemptsPerTask: 1 });
    expect(group!.phases.build.meanCostUsd).toBe(3);
    expect(group!.phases.fixes.meanCostUsd).toBe(0);
  });

  it("compares only the projects asked for, and only the period shown", async () => {
    const { stats, beta, clock } = scenario();
    const { models } = await stats(4, beta.id);
    expect(models.byBuild.map((g) => [g.tier, g.buildModel, g.medianCostUsd])).toEqual([
      ["deep", "claude-opus-5-5", 6],
    ]);
    expect(models.skipped).toBe(0);
    // Five weeks on, the tasks finished in what is now the previous period: compared with, not compared.
    clock(at(16, 12, 10));
    expect((await stats(4)).models).toEqual({ byBuild: [], byPlanAndBuild: [], skipped: 0 });
  });
});

describe("machines", () => {
  const machine = (id: string, name: string) => ({
    id,
    instanceId: `instance-${id}`,
    name,
    prefix: name[0]!.toUpperCase(),
    prefixFixed: false,
    routes: [],
    version: null,
    protocolVersion: null,
    platform: null,
    logins: null,
    lastSeenAt: null,
    createdAt: at(1).toISOString(),
  });

  it("has no rows when no machine is set up", async () => {
    const { alpha, task, finish, stats } = setup();
    finish(task(alpha.id, "Work").id);
    expect((await stats()).machines).toEqual([]);
  });

  it("counts a task under the machine holding it when it finished, one handed back before under this board, and scopes by project", async () => {
    const { s, alpha, beta, task, finish, stats, clock, db } = setup();
    const repos = createRepos(db);
    repos.machines.insert(machine("m1", "studio"));
    repos.machines.insert(machine("m2", "laptop"));
    const now = () => new Date().toISOString();
    clock(at(13, 9));
    const held = task(alpha.id, "Held");
    const back = task(alpha.id, "Back");
    const old = task(beta.id, "Named only");
    const local = task(beta.id, "Local");
    repos.events.append(held.id, now(), "board", "handed_over", { machine: "studio" });
    repos.events.append(back.id, now(), "board", "handed_over", { machine: "studio" });
    repos.events.append(back.id, now(), "studio", "released", { machine: "studio" });
    repos.events.append(old.id, now(), "board", "handed_over", { machine: "laptop" });
    clock(at(13, 10));
    for (const t of [held, back, old, local]) finish(t.id);
    // Handed back after finishing: the finish still counts where it happened.
    repos.events.append(held.id, now(), "studio", "released", { machine: "studio" });

    const rows = (await stats()).machines;
    expect(rows.map((r) => [r.id, r.name, r.tasksFinished])).toEqual([
      [null, "This board", 2],
      ["m1", "studio", 1],
      ["m2", "laptop", 1],
    ]);
    // Scoped to Alpha, the tasks in Beta drop out.
    const alphaRows = (await s.stats.weekly(4, [alpha.id])).machines;
    expect(alphaRows.map((r) => r.tasksFinished)).toEqual([1, 1, 0]);
  });

  it("counts a task a machine created and finished under that machine, with no hand-over logged", async () => {
    const { alpha, task, finish, stats, clock, db } = setup();
    const repos = createRepos(db);
    repos.machines.insert(machine("m1", "studio"));
    clock(at(13, 9));
    // What a machine's `created` entry leaves: the task numbered with the machine's prefix, held from the start.
    const made = task(alpha.id, "Follow-up made on studio");
    repos.tasks.update({ ...repos.tasks.get(made.id)!, numberPrefix: "S" });
    // One made by a machine removed since keeps its row, named from where it ran.
    const gone = task(alpha.id, "Made on a machine since removed");
    repos.tasks.update({
      ...repos.tasks.get(gone.id)!,
      numberPrefix: "O",
      ranOn: { machineId: "gone", name: "old box", prefix: "O" },
    });
    // Created on studio, then given back before it finished: this board's.
    const back = task(alpha.id, "Handed back");
    repos.tasks.update({ ...repos.tasks.get(back.id)!, numberPrefix: "S" });
    repos.events.append(back.id, new Date().toISOString(), "studio", "released", { machine: "studio" });
    clock(at(13, 10));
    for (const t of [made, gone, back]) finish(t.id);

    expect((await stats()).machines.map((r) => [r.id, r.name, r.tasksFinished])).toEqual([
      [null, "This board", 1],
      ["m1", "studio", 1],
      ["gone", "old box", 1],
    ]);
  });

  it("sums cost by the machine that read the usage and runs by the machine that made them, in the period only", async () => {
    const { s, alpha, task, stats, clock, db } = setup();
    const repos = createRepos(db);
    repos.machines.insert(machine("m1", "studio"));
    const t = task(alpha.id, "Work");
    const usage = {
      harness: "claude-code" as const,
      sourceFile: "",
      source: "run_output" as const,
      taskId: t.id,
      purpose: null,
      model: "claude-sonnet-5-5",
      tokens: { ...EMPTY_TOKEN_USAGE, input: 10 },
    };
    repos.sessionUsage.add([{ ...usage, sessionId: "b", day: "2026-10-13", reportedCostUsd: 0.5 }]);
    repos.sessionUsage.replaceFromMachine("m1", t.id, [
      { ...usage, sessionId: "a", day: "2026-10-13", reportedCostUsd: 2, ofTask: true },
      // The previous period doesn't count.
      { ...usage, sessionId: "c", day: "2026-09-10", reportedCostUsd: 7, ofTask: true },
    ]);
    const run = (key: string, status: "succeeded" | "failed", on: { id: string; name: string } | null) => {
      const recorded = s.autopilot.record({
        automation: "auto_archive",
        candidate: { dedupeKey: key, summary: "do it", projectId: alpha.id, taskId: t.id },
        dryRun: false,
      })!;
      s.autopilot.start(recorded.id);
      s.autopilot.finish(recorded.id, { status });
      repos.autopilotRuns.update({ ...repos.autopilotRuns.get(recorded.id)!, machine: on });
    };
    clock(at(13, 9));
    run("1", "failed", { id: "m1", name: "studio" });
    clock(at(13, 10));
    run("2", "succeeded", { id: "m1", name: "studio" });
    clock(at(13, 11));
    run("3", "succeeded", null);
    // A machine removed since keeps its runs, under the name the run kept.
    clock(at(13, 12));
    run("4", "failed", { id: "gone", name: "old box" });

    expect((await stats()).machines).toEqual([
      { id: null, name: "This board", tasksFinished: 0, costUsd: 0.5, autopilotRuns: 1, failedRuns: 0 },
      { id: "m1", name: "studio", tasksFinished: 0, costUsd: 2, autopilotRuns: 2, failedRuns: 1 },
      { id: "gone", name: "old box", tasksFinished: 0, costUsd: 0, autopilotRuns: 1, failedRuns: 1 },
    ]);
  });
});
