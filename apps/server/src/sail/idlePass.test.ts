import { StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedLarge } from "../dev/largeSeed.ts";
import { LOCAL_OWNER } from "../http/caller.ts";
import { asRequester, requesterOf } from "../services/requester.ts";
import { createTestHarness } from "../test/harness.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { createSailEngine } from "./engine.ts";

// What the server does by itself must not grow with the board faster than the board does: with 420 tasks a pass that
// found nothing to do once took 1.7 s, every few seconds (#530). Counted in queries and rows, which are the same on
// every computer, never in time.

afterEach(() => void vi.restoreAllMocks());

/** Counts what `fn` asks the database, as the statements run and the rows they give. */
async function counted(fn: () => Promise<void>): Promise<{ queries: number; rows: number }> {
  const seen = { queries: 0, rows: 0 };
  // oxlint-disable-next-line typescript/unbound-method -- called with its statement below
  const { all, get } = StatementSync.prototype;
  vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...params) {
    const rows = all.apply(this, params);
    seen.queries += 1;
    seen.rows += rows.length;
    return rows;
  });
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...params) {
    seen.queries += 1;
    seen.rows += 1;
    return get.apply(this, params);
  });
  await fn();
  vi.restoreAllMocks();
  return seen;
}

function boardOf(tasks: number) {
  const h = createTestHarness();
  asRequester(requesterOf(LOCAL_OWNER), () =>
    seedLarge(h.services, h.db, { tasks, logbookEntries: tasks * 20, runs: tasks * 5 }),
  );
  const engine = createSailEngine({ services: () => h.services, bus: h.bus, reminders: true });
  const pass = async () => {
    await engine.pass();
    await engine.idle();
  };
  return { ...h, pass };
}

describe("a pass of Sail that finds nothing to do", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const settled = async (tasks: number) => {
    const board = boardOf(tasks);
    // The first ones record what the seed left to do.
    for (let i = 0; i < 3; i++) await board.pass();
    return board;
  };

  it("asks a board three times as large hardly more, and reads each task once, not once per automation", async () => {
    const [small, large] = [await settled(90), await settled(270)];
    const [few, many] = [await counted(small.pass), await counted(large.pass)];
    expect(many.queries).toBeLessThan(few.queries * 1.5);
    // Under two rows for each task more: 1,130 in all when this was written, and 2,440 before the list of tasks was kept.
    expect(many.rows - few.rows).toBeLessThan(180 * 2);

    // Once an agent changed a task, that one is read again, and not the board.
    const [task] = large.services.tasks.summaries({ status: "backlog" });
    large.services.tasks.addNote(task!.id, "Read again", "user");
    const again = await counted(large.pass);
    expect(again.queries).toBeLessThan(many.queries + 50);
    expect(again.rows).toBeLessThan(many.rows + 100);
  });

  it("finds a task's last note and last clean review by an index, not by reading its whole history", async () => {
    const { db, services } = await settled(30);
    const plans: string[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- called with its statement below
    const { all } = StatementSync.prototype;
    vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...params) {
      if (/MAX\(/.test(this.sourceSQL)) {
        const plan = all.apply(db.prepare(`EXPLAIN QUERY PLAN ${this.sourceSQL}`), params);
        plans.push(plan.map((row) => String(row.detail)).join("\n"));
      }
      return all.apply(this, params);
    });
    const [task] = services.tasks.summaries({ status: "backlog" });
    services.tasks.addNote(task!.id, "Read again", "user");
    services.tasks.summaries();
    const found = plans.join("\n");
    expect(found).toContain("USING COVERING INDEX logbook_entries_type (task_id=? AND type=?)");
    expect(found).toContain("USING INDEX sail_runs_task_automation (task_id=? AND automation=? AND status=?)");
  });
});
