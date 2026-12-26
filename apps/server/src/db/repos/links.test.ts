import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createLinksRepo } from "./links.ts";
import type { Sql } from "./sql.ts";

describe("agentsOnMachines", () => {
  it("looks up the links of the tasks on a machine, and never reads all there are", () => {
    const { db } = createTestHarness();
    // The query itself, as the repo sends it, on the database as the migrations leave it.
    const sent: string[] = [];
    const sql = createLinksRepo({
      all: (query: string) => {
        sent.push(query);
        return [];
      },
    } as unknown as Sql);
    sql.agentsOnMachines();
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sent[0]!}`).all() as Array<{ detail: string }>).map((r) => r.detail);
    expect(plan.filter((step) => step.startsWith("SCAN"))).toEqual([expect.stringMatching(/^SCAN h\b/)]);
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH l USING .*task_id=\?/));
  });
});
