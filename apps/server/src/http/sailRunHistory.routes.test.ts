import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  prReviewDedupeKey,
  SAIL_REVIEW_PRS,
  type SailOverview,
  type SailRun,
  type SailRunPage,
  type DeleteSailRunsResult,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

const DAY = 24 * 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** On Cortex what Sail keeps is the owner's to change, signed in with a browser: `h.request` is that browser's. */
async function setup() {
  const harness = createTestHarness();
  const h = { ...harness, request: (await signInBrowser(harness)).request };
  const alpha = h.services.projects.create({
    title: "Alpha",
    repository: "github.com/acme/alpha",
  });
  const beta = h.services.projects.create({
    title: "Beta",
    repository: "github.com/acme/beta",
  });
  const repo = createRepos(h.db).sailRuns;
  let n = 0;
  const insert = (over: Partial<SailRun> = {}): SailRun => {
    n += 1;
    const createdAt = over.createdAt ?? ago(10 * DAY);
    const run: SailRun = {
      id: `run-${String(n).padStart(3, "0")}`,
      automation: "orchestrate",
      taskId: null,
      projectId: alpha.id,
      dedupeKey: `k${n}`,
      status: "succeeded",
      summary: `summary ${n}`,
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
      createdAt,
      startedAt: createdAt,
      finishedAt: createdAt,
      updatedAt: createdAt,
      ...over,
    };
    repo.insert(run);
    return run;
  };
  const history = async (query: string) => h.request(`/api/sail/runs/history?${query}`);
  const page = async (query: string) => (await (await history(query)).json()) as SailRunPage;
  const ids = async (query: string) => (await page(query)).runs.map((r) => r.id);
  const del = async (json: unknown) =>
    (await (await h.request("/api/sail/runs/delete", { method: "POST", json })).json()) as DeleteSailRunsResult;
  const count = () => (h.db.prepare("SELECT count(*) AS n FROM sail_runs").get() as { n: number }).n;
  return { h, alpha, beta, insert, history, page, ids, del, count };
}

describe("POST /api/sail/runs/delete", () => {
  it("deletes the runs asked for by id and publishes sail.changed", async () => {
    const { h, insert, del, count } = await setup();
    insert();
    insert();
    insert();
    h.events.length = 0;
    const result = await del({ ids: ["run-001", "run-003", "missing"] });
    expect(result).toEqual({
      preview: false,
      deleted: 2,
      kept: 0,
      keptReasons: [],
    });
    expect(count()).toBe(1);
    expect(h.events.some((e) => e.type === "sail.changed")).toBe(true);
  });

  it("deletes every run matching a filter, and only those", async () => {
    const { insert, del, count, ids } = await setup();
    insert({ createdAt: "2026-03-01T00:00:00.000Z" });
    insert({ createdAt: "2026-03-02T00:00:00.000Z" });
    insert({ createdAt: "2026-03-03T00:00:00.000Z" });
    insert({ createdAt: "2026-03-01T00:00:00.000Z", automation: "review_prs" });
    // `until` is exclusive: the run at exactly that time stays.
    const result = await del({
      filter: { automation: "orchestrate", until: "2026-03-02T00:00:00.000Z" },
    });
    expect(result.deleted).toBe(1);
    expect(count()).toBe(3);
    expect(await ids("automation=all")).toEqual(["run-003", "run-002", "run-004"]);
  });

  it("a preview counts what would go and deletes nothing", async () => {
    const { h, insert, del, count } = await setup();
    insert();
    insert({ status: "running", finishedAt: null });
    h.events.length = 0;
    const result = await del({ filter: { automation: "all" }, preview: true });
    expect(result).toEqual({
      preview: true,
      deleted: 1,
      kept: 1,
      keptReasons: [{ reason: "active", count: 1 }],
    });
    expect(count()).toBe(2);
    expect(h.events).toEqual([]);
  });

  it("keeps runs still queued or running", async () => {
    const { insert, del, count } = await setup();
    insert({ status: "queued", finishedAt: null });
    insert({ status: "running", finishedAt: null });
    const result = await del({ filter: { automation: "all" } });
    expect(result).toMatchObject({
      deleted: 0,
      kept: 2,
      keptReasons: [{ reason: "active", count: 2 }],
    });
    expect(count()).toBe(2);
  });

  it("keeps a run whose worktree is still on disk, and deletes it once the folder is gone", async () => {
    const { insert, del, count } = await setup();
    const dir = mkdtempSync(join(tmpdir(), "aboard-run-worktree-"));
    insert({ runner: "headless", worktreePath: dir });
    insert({ runner: "headless", worktreePath: join(dir, "gone") });
    const result = await del({ filter: { automation: "all" } });
    expect(result).toMatchObject({
      deleted: 1,
      kept: 1,
      keptReasons: [{ reason: "worktree", count: 1 }],
    });
    expect(count()).toBe(1);
  });

  it("keeps a run whose worktree is on the machine still holding its task, wherever Cortex looks on its own disk", async () => {
    const { h, alpha, insert, del, count } = await setup();
    const machine = h.services.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d-1" }],
    });
    const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
    const task = h.services.tasks.create({ projectId: alpha.id, title: "Done there", plan });
    h.services.tasks.move(task.id, { status: "done" }, "user");
    // Done, but its thread still works there, so the machine holds it (sync.ts' stillWorking).
    const holds = createRepos(h.db).holds;
    holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
    // The path is the machine's: there is nothing at it here.
    insert({
      taskId: task.id,
      automation: "start_planned",
      runner: "headless",
      worktreePath: "/home/someone/.aboard-runner/worktrees/app/1-aaaaaaaa",
      sentTo: { id: machine.id, name: "engine" },
    });
    expect(await del({ filter: { automation: "all" } })).toMatchObject({
      deleted: 0,
      keptReasons: [{ reason: "machine_worktree", count: 1 }],
    });
    expect(count()).toBe(1);
    // Taken back while the machine was away: it still has to be told, and cleans up then, so the row stays.
    holds.delete(task.id);
    holds.setLost({ taskId: task.id, machineId: machine.id, lostAt: new Date().toISOString() });
    expect(await del({ filter: { automation: "all" } })).toMatchObject({ deleted: 0 });
    // Told, which had the machine clean up its worktrees: the run may go.
    holds.deleteLost(task.id, machine.id);
    expect(await del({ filter: { automation: "all" } })).toMatchObject({ deleted: 1 });
  });

  it("keeps runs on a task that isn't done, and lets go of them once it is done or archived", async () => {
    const { h, alpha, insert, del, count } = await setup();
    const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
    const open = h.services.tasks.create({
      projectId: alpha.id,
      title: "Open",
      plan,
    });
    const finished = h.services.tasks.create({
      projectId: alpha.id,
      title: "Finished",
      plan,
    });
    h.services.tasks.move(finished.id, { status: "done" }, "user");
    insert({ taskId: open.id, automation: "review_prs" });
    insert({ taskId: finished.id, automation: "review_prs" });
    const result = await del({ filter: { automation: "review_prs" } });
    expect(result).toMatchObject({
      deleted: 1,
      kept: 1,
      keptReasons: [{ reason: "open_task", count: 1 }],
    });
    expect(count()).toBe(1);
  });

  it("keeps Auto-archive and custom runs on a task, whose keys stop them acting on it again", async () => {
    const { h, alpha, insert, del, count } = await setup();
    const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
    const finished = h.services.tasks.create({
      projectId: alpha.id,
      title: "Finished",
      plan,
    });
    h.services.tasks.move(finished.id, { status: "done" }, "user");
    insert({ taskId: finished.id, automation: "auto_archive" });
    insert({ taskId: finished.id, automation: "custom:abc" });
    insert({ taskId: finished.id, automation: "review_prs" });
    // A task-less custom run (a schedule slot) is only held by its age.
    insert({ automation: "custom:abc" });
    const result = await del({ filter: { automation: "all" } });
    expect(result).toMatchObject({
      deleted: 2,
      kept: 2,
      keptReasons: [{ reason: "task_key", count: 2 }],
    });
    expect(count()).toBe(2);
  });

  it("keeps each scheduled agent's latest successful answer per project", async () => {
    const { insert, del, beta, count } = await setup();
    const answer = (at: string, over: Partial<SailRun> = {}) =>
      insert({
        output: { kind: "scheduled_agent", summary: "s", handover: "h" },
        createdAt: at,
        finishedAt: at,
        ...over,
      });
    answer(ago(30 * DAY));
    answer(ago(20 * DAY));
    // The newest run failed and left no answer, so the one before it is still the latest.
    insert({ status: "failed", output: null, createdAt: ago(15 * DAY) });
    // Another project and another automation each keep their own.
    answer(ago(25 * DAY), { projectId: beta.id });
    answer(ago(25 * DAY), { automation: "custom:abc" });
    const result = await del({ filter: { automation: "all" } });
    expect(result).toMatchObject({
      deleted: 2,
      kept: 3,
      keptReasons: [{ reason: "latest_answer", count: 3 }],
    });
    expect(count()).toBe(3);
  });

  it("keeps runs less than a day old", async () => {
    const { insert, del, count } = await setup();
    insert({ createdAt: ago(2 * 60 * 60_000) });
    insert({ createdAt: ago(2 * DAY) });
    const result = await del({ filter: { automation: "all" } });
    expect(result).toMatchObject({
      deleted: 1,
      kept: 1,
      keptReasons: [{ reason: "recent", count: 1 }],
    });
    expect(count()).toBe(1);
  });

  it("applies the same rules to ids as to a filter", async () => {
    const { insert, del, count } = await setup();
    insert({ status: "running", finishedAt: null });
    insert();
    const result = await del({ ids: ["run-001", "run-002"] });
    expect(result).toMatchObject({ deleted: 1, kept: 1 });
    expect(count()).toBe(1);
  });
});

describe("auto-pause", () => {
  const fail = (
    h: Awaited<ReturnType<typeof setup>>["h"],
    projectId: string,
    n: number,
    error = "exited with code 1",
  ) => {
    const run = h.services.sail.record({
      automation: "orchestrate",
      candidate: {
        dedupeKey: `slot:${n}`,
        summary: "look over the project",
        projectId,
      },
      dryRun: false,
    })!;
    h.services.sail.start(run.id);
    return h.services.sail.finish(run.id, { status: "failed", error });
  };

  it("pauses an automation in a project after three failures in a row there, with the reason", async () => {
    const { h, alpha, beta } = await setup();
    fail(h, alpha.id, 1);
    fail(h, alpha.id, 2);
    fail(h, beta.id, 3);
    expect(h.services.sail.isAutoPaused("orchestrate", alpha.id)).toBe(false);
    fail(h, alpha.id, 4, "the last error");
    expect(h.services.sail.isAutoPaused("orchestrate", alpha.id)).toBe(true);
    expect(h.services.sail.isAutoPaused("orchestrate", beta.id)).toBe(false);
    const overview = (await (await h.request("/api/sail")).json()) as SailOverview;
    expect(overview.autoPaused).toEqual([
      expect.objectContaining({
        automation: "orchestrate",
        projectId: alpha.id,
        projectTitle: "Alpha",
        reason: "Failed 3 times in a row. The last: the last error",
      }),
    ]);
    const inbox = h.services.notifications.list().items;
    expect(inbox.some((n) => n.title === "Orchestrate paused in Alpha")).toBe(true);
  });

  it("doesn't count a success in between, or a board restart", async () => {
    const { h, alpha } = await setup();
    fail(h, alpha.id, 1);
    fail(h, alpha.id, 2);
    const ok = h.services.sail.record({
      automation: "orchestrate",
      candidate: { dedupeKey: "ok", summary: "s", projectId: alpha.id },
      dryRun: false,
    })!;
    h.services.sail.start(ok.id);
    h.services.sail.finish(ok.id, {});
    fail(h, alpha.id, 3);
    fail(h, alpha.id, 4, "The board restarted while this run was going");
    fail(h, alpha.id, 5);
    expect(h.services.sail.isAutoPaused("orchestrate", alpha.id)).toBe(false);
  });

  describe("of a pull request's reviewers", () => {
    const failReview = (h: Awaited<ReturnType<typeof setup>>["h"], projectId: string, pr: string, reviewer: string) => {
      const candidate = {
        dedupeKey: prReviewDedupeKey(pr, "a".repeat(40), reviewer),
        summary: `review ${pr}`,
        projectId,
      };
      const run = h.services.sail.record({ automation: SAIL_REVIEW_PRS, candidate, dryRun: false })!;
      h.services.sail.start(run.id);
      h.services.sail.finish(run.id, { status: "failed", error: "No reviewer is set up" });
    };
    const reviewers = ["one", "two", "three"];

    it("counts those that fail together once", async () => {
      const { h, alpha } = await setup();
      const paused = () => h.services.sail.isAutoPaused(SAIL_REVIEW_PRS, alpha.id);
      for (const pr of ["pr1", "pr2"]) for (const r of reviewers) failReview(h, alpha.id, pr, r);
      expect(paused()).toBe(false);
      failReview(h, alpha.id, "pr3", "one");
      expect(paused()).toBe(true);
    });

    it("counts three pull requests, however many other runs came between their failures", async () => {
      const { h, alpha, insert } = await setup();
      const old = (pr: string, reviewer: string, status: SailRun["status"], hours: number) =>
        insert({
          automation: SAIL_REVIEW_PRS,
          dedupeKey: prReviewDedupeKey(pr, "a".repeat(40), reviewer),
          status,
          error: status === "failed" ? "No reviewer is set up" : null,
          createdAt: ago(hours * 60 * 60_000),
        });
      old("pr1", "one", "failed", 50);
      for (let n = 0; n < 30; n += 1) old(`moved${n}`, "one", "skipped", 40);
      for (let n = 0; n < 30; n += 1) old("pr2", `r${n}`, "failed", 30);
      failReview(h, alpha.id, "pr3", "one");
      expect(h.services.sail.isAutoPaused(SAIL_REVIEW_PRS, alpha.id)).toBe(true);
    });

    it.each([
      { order: ["failed", "failed", "succeeded"] as const, pauses: false },
      { order: ["succeeded", "failed", "failed"] as const, pauses: true },
    ])("starts again after a success, by when each was recorded in one millisecond: $order", async (c) => {
      const { h, alpha, insert } = await setup();
      const createdAt = ago(DAY);
      for (const status of c.order) insert({ automation: SAIL_REVIEW_PRS, status, createdAt });
      failReview(h, alpha.id, "pr3", "one");
      expect(h.services.sail.isAutoPaused(SAIL_REVIEW_PRS, alpha.id)).toBe(c.pauses);
    });
  });

  it("resumes, counting failures again from then", async () => {
    const { h, alpha } = await setup();
    for (const n of [1, 2, 3]) fail(h, alpha.id, n);
    const resume = (json: unknown) => h.request("/api/sail/auto-pauses/resume", { method: "POST", json });
    expect((await resume({ automation: "orchestrate", projectId: alpha.id })).status).toBe(204);
    expect(h.services.sail.isAutoPaused("orchestrate", alpha.id)).toBe(false);
    // Resuming again: nothing is paused.
    expect((await resume({ automation: "orchestrate", projectId: alpha.id })).status).toBe(409);
    // Failures count from the millisecond after Resume.
    await new Promise((resolve) => setTimeout(resolve, 2));
    fail(h, alpha.id, 4);
    fail(h, alpha.id, 5);
    expect(h.services.sail.isAutoPaused("orchestrate", alpha.id)).toBe(false);
    fail(h, alpha.id, 6);
    expect(h.services.sail.isAutoPaused("orchestrate", alpha.id)).toBe(true);
  });
});
