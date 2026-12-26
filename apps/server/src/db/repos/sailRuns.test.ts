import { prReviewDedupeKey, reviewHandoffKey, SAIL_REVIEW_PRS, type SailRun } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createRepos } from "./index.ts";
import { createSailRunsRepo } from "./sailRuns.ts";
import type { Sql } from "./sql.ts";

function setup() {
  const h = createTestHarness();
  const project = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
  const task = h.services.tasks.create({ projectId: project.id, title: "One", plan });
  const other = h.services.tasks.create({ projectId: project.id, title: "Two", plan });
  const repo = createRepos(h.db).sailRuns;
  let n = 0;
  const insert = (over: Partial<SailRun> & { handoff?: string; counts?: Partial<Record<string, number>> }) => {
    const { handoff = "clean", counts = {}, ...rest } = over;
    n += 1;
    repo.insert({
      id: `run-${n}`,
      automation: SAIL_REVIEW_PRS,
      taskId: task.id,
      projectId: project.id,
      dedupeKey: `k${n}`,
      status: "succeeded",
      summary: "",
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
      output: { kind: "pr_review", handoff, counts: { blocking: 0, major: 0, minor: 0, nit: 0, ...counts } },
      model: null,
      createdAt: "2026-01-01T10:00:00.000Z",
      startedAt: "2026-01-01T10:00:00.000Z",
      finishedAt: "2026-01-01T10:01:00.000Z",
      updatedAt: "2026-01-01T10:01:00.000Z",
      ...rest,
    });
  };
  return { repo, task, other, insert };
}

describe("sailRuns.cleanPrReviewTimes", () => {
  it("is the start of the newest clean, succeeded, real Review PRs run, per task", () => {
    const { repo, task, other, insert } = setup();
    insert({ startedAt: "2026-01-01T11:00:00.000Z" });
    insert({ startedAt: "2026-01-01T12:00:00.000Z" });
    insert({ startedAt: "2026-01-01T13:00:00.000Z", taskId: other.id });
    expect(repo.cleanPrReviewTimes([task.id, other.id])).toEqual(
      new Map([
        [task.id, "2026-01-01T12:00:00.000Z"],
        [other.id, "2026-01-01T13:00:00.000Z"],
      ]),
    );
    expect(repo.cleanPrReviewTimes([other.id])).toEqual(new Map([[other.id, "2026-01-01T13:00:00.000Z"]]));
  });

  it("skips runs that failed, were dry, belong to another automation or asked for fixes", () => {
    const { repo, task, insert } = setup();
    insert({ status: "failed" });
    insert({ dryRun: true });
    insert({ automation: "fix_prs" });
    insert({ handoff: "fix" });
    insert({ handoff: "gave_up" });
    insert({ output: null });
    expect(repo.cleanPrReviewTimes([task.id]).size).toBe(0);
  });

  it("skips a clean hand-off that still reported blocking or major issues, but not minor ones", () => {
    const { repo, task, insert } = setup();
    insert({ counts: { major: 1 }, startedAt: "2026-01-01T12:00:00.000Z" });
    insert({ counts: { blocking: 1 }, startedAt: "2026-01-01T13:00:00.000Z" });
    expect(repo.cleanPrReviewTimes([task.id]).size).toBe(0);
    insert({ counts: { minor: 2 }, startedAt: "2026-01-01T11:00:00.000Z" });
    expect(repo.cleanPrReviewTimes([task.id]).get(task.id)).toBe("2026-01-01T11:00:00.000Z");
  });
});

describe("sailRuns: which flags still stand", () => {
  // Flags only stand while they are newer than the task's last status change, which is now.
  const at = (minute: number) => new Date(Date.UTC(2100, 0, 1, 10, minute)).toISOString();
  const HEAD = "a".repeat(40);

  function flags() {
    const t = setup();
    let minute = 0;
    const add = (dedupeKey: string, over: Partial<SailRun>) => {
      const when = at((minute += 1));
      t.insert({ dedupeKey, createdAt: when, finishedAt: when, updatedAt: when, ...over });
    };
    return {
      ...t,
      fail: (key: string, over: Partial<SailRun> = {}) =>
        add(key, { status: "failed", error: key, needsAttention: true, ...over }),
      succeed: (key: string, over: Partial<SailRun> = {}) => add(key, over),
      standing: () => ({
        card: t.repo.attentionFor([t.task.id]).get(t.task.id) ?? null,
        failures: t.repo.standingFailures(50).map((r) => r.dedupeKey),
      }),
    };
  }
  const codex = prReviewDedupeKey("L1", HEAD, "codex");

  it("keeps a failed review's flag through the hand-off, other reviewers and other PRs", () => {
    const { fail, succeed, standing } = flags();
    fail(codex);
    succeed(prReviewDedupeKey("L1", HEAD));
    succeed(reviewHandoffKey("L1", HEAD, "review@1"));
    succeed(prReviewDedupeKey("L2", HEAD, "codex"));
    expect(standing()).toEqual({ card: codex, failures: [codex] });
  });

  it("clears it once the same reviewer, or any run at another head, succeeds", () => {
    for (const later of [`${codex}:2`, prReviewDedupeKey("L1", "b".repeat(40))]) {
      const { fail, succeed, standing } = flags();
      fail(codex);
      succeed(later, { dryRun: true });
      succeed(later, { status: "skipped" });
      expect(standing()).toEqual({ card: codex, failures: [codex] });
      succeed(`${later}:3`);
      expect(standing()).toEqual({ card: null, failures: [] });
    }
  });

  it("keeps other automations' rule: any later success on the task clears the flag", () => {
    const { fail, succeed, standing, other } = flags();
    fail("fix:a", { automation: "fix_prs" });
    succeed("fix:other-task", { automation: "fix_prs", taskId: other.id });
    succeed(codex);
    expect(standing()).toEqual({ card: "fix:a", failures: ["fix:a"] });
    succeed("fix:b", { automation: "fix_prs" });
    expect(standing()).toEqual({ card: null, failures: [] });
  });

  it("fills the list of failures to its limit past answered ones", () => {
    const { fail, succeed, repo } = flags();
    fail("start:a", { automation: "start_planned" });
    fail(codex);
    succeed(`${codex}:2`);
    expect(repo.standingFailures(1).map((r) => r.dedupeKey)).toEqual(["start:a"]);
  });
});

describe("sailRuns model", () => {
  it("keeps what a run ran on, and reads an odd stored value as none", () => {
    const { repo, insert } = setup();
    const model = { provider: "codex", model: "gpt-5.5", effort: "high", source: "board" };
    insert({ model });
    insert({});
    expect(repo.get("run-1")?.model).toEqual(model);
    expect(repo.get("run-2")?.model).toBeNull();
  });
});

describe("countWithStatus", () => {
  it("counts by the index of the statuses, without reading a run", () => {
    const { db } = createTestHarness();
    const sent: string[] = [];
    const repo = createSailRunsRepo({
      all: (query: string) => {
        sent.push(query);
        return [{ n: 2 }];
      },
    } as unknown as Sql);
    expect(repo.countWithStatus(["running"])).toBe(2);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sent[0]!}`).all("[]") as Array<{ detail: string }>;
    expect(plan.map((r) => r.detail)).toContainEqual(
      expect.stringMatching(/^SEARCH sail_runs USING COVERING INDEX sail_runs_status/),
    );
  });
});
