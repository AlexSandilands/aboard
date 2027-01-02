import { StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedLarge } from "../dev/largeSeed.ts";
import { createRepos } from "../db/repos/index.ts";
import { LOCAL_OWNER } from "../http/caller.ts";
import { startOfDay } from "../sail/limits.ts";
import { createTestHarness } from "../test/harness.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { asRequester, requesterOf } from "./requester.ts";

// Every open window asks for the overview again after most live events, and it once read every run there ever was, several
// times over: a quarter of a second in which the server answered nothing else (#729).

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function board() {
  const h = createTestHarness();
  asRequester(requesterOf(LOCAL_OWNER), () =>
    seedLarge(h.services, h.db, { tasks: 48, logbookEntries: 48, runs: 200 }),
  );
  return h;
}

describe("Sail's overview", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("reads runs by when they were or by the newest few, never an automation's whole history", () => {
    const h = board();
    const repo = createRepos(h.db).sailRuns;
    // Flagged failures, one of them a review: whether a later run answered them is asked too.
    const tasks = ["fix_prs", "review_prs"].map((automation) => {
      const { id, taskId } = h.db
        .prepare("SELECT id, task_id AS taskId FROM sail_runs WHERE automation = ? ORDER BY finished_at DESC LIMIT 1")
        .get(automation) as { id: string; taskId: string };
      h.db
        .prepare("UPDATE sail_runs SET status = 'failed', needs_attention = 1, updated_at = '9999' WHERE id = ?")
        .run(id);
      return taskId;
    });
    const asked = new Set<string>();
    // oxlint-disable-next-line typescript/unbound-method -- called with its statement below
    const { all, get } = StatementSync.prototype;
    vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...params) {
      asked.add(this.sourceSQL);
      return all.apply(this, params);
    });
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...params) {
      asked.add(this.sourceSQL);
      return get.apply(this, params);
    });
    expect(h.services.sail.overview().needsYou.filter((n) => n.kind === "failed_run")).not.toEqual([]);
    expect(repo.attentionFor(tasks).size).toBeGreaterThan(0);
    vi.restoreAllMocks();

    const steps = [...asked]
      .filter((sql) => sql.includes("sail_runs"))
      .flatMap((sql) => {
        const plan = h.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
        return plan.map(({ detail }) => ({ sql, detail }));
      })
      .filter(({ detail }) => /^(SCAN|SEARCH) (sail_runs|r|s|l)\b/.test(detail));
    expect(steps.length).toBeGreaterThan(4);
    const bounded = [
      // From a time on.
      /\((automation=\? AND )?(created_at|started_at)>\?\)/,
      // The ones going now, and the failed ones, of which there are few; one run; and those of one task.
      /\((status|id|rowid|task_id)=\?/,
    ];
    // The newest finished ones, in the index's order: a LIMIT, or a MIN, stops after as many. Nothing else may use it.
    const newest = ({ sql, detail }: (typeof steps)[number]) =>
      /^SEARCH .* INDEX sail_runs_finished\b/.test(detail) && /finished_at DESC, (l\.)?rowid DESC LIMIT/.test(sql);
    expect(steps.filter((step) => !newest(step) && !bounded.some((ok) => ok.test(step.detail)))).toEqual([]);
  });

  it("says what reading every run said", () => {
    // Midday: what was made in the last hours is today's.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 10, 12) });
    const h = board();
    const { db } = h;
    const machines = h.services.fleet.list().map((m) => m.id);
    const now = Date.now();
    const today = startOfDay(new Date());
    const minute = (n: number) => new Date(now - n * 60_000).toISOString();
    const insert = db.prepare(
      `INSERT INTO sail_runs (id, automation, dedupe_key, status, summary, dry_run, cost_usd, created_at, started_at,
         finished_at, updated_at, machine_id, sent_to_id, ran_on_id)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const pick = <T>(from: readonly T[], i: number): T => from[i % from.length]!;
    const automations = ["review_prs", "fix_prs", "orchestrate", "start_planned", "auto_archive", "custom:gone"];
    const keys = ["k:", "fix:gave_up:", "retried:x:fix:gave_up:", "machine:", "check-failed:", "handover:"];
    for (let i = 0; i < 1200; i++) {
      // Three in a row finish at the same moment, and every other one is from today.
      const made = i % 2 ? minute(Math.floor(i / 6)) : minute(Math.floor(i / 6) * 90);
      const status = pick(["succeeded", "failed", "skipped", "succeeded", "running"], i * 7 + Math.floor(i / 5));
      const machine = pick([null, ...machines, "removed"], Math.floor(i / 3));
      insert.run(
        `varied-${i}`,
        pick(automations, i * 5 + Math.floor(i / 11)),
        `${pick(keys, Math.floor(i / 7))}${i}`,
        status,
        i % 13 === 0 ? 1 : 0,
        i % 4 ? 0.25 : null,
        made,
        status === "skipped" ? null : made,
        status === "running" ? null : made,
        made,
        i % 3 === 0 ? machine : null,
        i % 3 === 1 ? machine : null,
        i % 3 === 2 ? machine : null,
      );
    }

    const agents = h.services.sail.automations().filter((a) => a.needsAgent);
    // Each machine's own count, which its limits go by, added up: a removed machine's runs are in none.
    const each = [null, ...machines].map((id) =>
      h.services.sail.usage(
        agents.map((a) => a.key),
        today,
        id,
      ),
    );
    const overview = h.services.sail.overview();
    expect(overview.today.agentRuns).toBe(each.reduce((sum, u) => sum + u.started, 0));
    expect(overview.today.agentRuns).toBeGreaterThan(0);
    expect(overview.today.spendUsd).toBeCloseTo(each.reduce((sum, u) => sum + u.spendUsd, 0));
    const everywhere = db
      .prepare("SELECT SUM(cost_usd) AS usd FROM sail_runs WHERE dry_run = 0 AND created_at >= ?")
      .get(today) as { usd: number };
    expect(overview.today.spendUsd).toBeLessThan(everywhere.usd);

    const ranked = db
      .prepare(
        `SELECT id, automation, status, finished_at AS at,
           ROW_NUMBER() OVER (PARTITION BY automation ORDER BY finished_at DESC, rowid DESC) AS n
         FROM sail_runs WHERE dry_run = 0 AND finished_at IS NOT NULL ORDER BY automation, n`,
      )
      .all() as { id: string; automation: string; status: string; at: string; n: number }[];
    expect(overview.lastRuns).toEqual(
      ranked.filter((r) => r.n === 1).map(({ automation, status, at }) => ({ automation, status, at })),
    );

    // Orchestrate's hint counts the week's runs from when its setting last changed.
    const changedAt = minute(2 * 24 * 60);
    db.prepare("UPDATE sail_settings SET updated_at = ? WHERE automation = 'orchestrate'").run(changedAt);
    const { n } = db
      .prepare(
        `SELECT COUNT(*) AS n FROM sail_runs WHERE automation = 'orchestrate' AND dry_run = 0 AND status <> 'skipped'
           AND created_at >= ?`,
      )
      .get(changedAt) as { n: number };
    expect(h.services.sail.week("orchestrate").runs).toBeGreaterThan(n);
    expect(h.services.sail.overview().hints.map((hint) => hint.text)).toContainEqual(
      expect.stringContaining(`Ran ${n} times this week`),
    );

    const repo = createRepos(db).sailRuns;
    for (const automation of automations) {
      expect(repo.latestFinishedOf(automation, 10).map((r) => r.id)).toEqual(
        ranked.filter((r) => r.automation === automation && r.n <= 10).map((r) => r.id),
      );
    }
  });
});
