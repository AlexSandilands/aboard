import { SAIL_START_PLANNED, type BoardDump, type MigrationExtras } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fitMigration } from "./fit.ts";

// Fitting a board from an old board server for Cortex: two projects of one repository become one.

describe("combining two projects of one repository", () => {
  const repository = "github.com/o/r";
  const startPlanned = (scopeId: string, mode: string) => ({
    scope_kind: "project",
    scope_id: scopeId,
    automation: SAIL_START_PLANNED,
    mode,
  });
  const fit = (sailSettings: ReturnType<typeof startPlanned>[], pauses: Record<string, unknown>[] = []) =>
    fitMigration(
      {
        // The one kept is the older, `z`, whose id sorts after the other's.
        projects: [
          { id: "a", repository, created_at: "2026-02-01" },
          { id: "z", repository, created_at: "2026-01-01" },
        ],
        tasks: [],
        sail_custom: [],
        manifest: { counts: {} },
        sail_settings: sailSettings,
      } as unknown as BoardDump,
      { settings: [], tables: { sail_auto_pauses: pauses } } as unknown as MigrationExtras,
      { board: "B", at: "2026-12-01" },
    );

  it("keeps the switches of the project kept, whatever order the rows came in", () => {
    for (const rows of [
      [startPlanned("a", "on"), startPlanned("z", "off")],
      [startPlanned("z", "off"), startPlanned("a", "on")],
    ]) {
      const { dump } = fit(rows);
      expect(dump.projects.map((p) => p.id)).toEqual(["z"]);
      expect(dump.sail_settings).toEqual([expect.objectContaining({ scope_id: "z", mode: "off" })]);
    }
    // One the kept project hasn't set comes from the other.
    expect(fit([startPlanned("a", "on")]).dump.sail_settings).toEqual([
      expect.objectContaining({ scope_id: "z", mode: "on" }),
    ]);
  });

  it("keeps the automatic pauses of the project kept", () => {
    const pause = (projectId: string, why: string) => ({ automation: SAIL_START_PLANNED, project_id: projectId, why });
    const { extras } = fit([], [pause("a", "the other's"), pause("z", "its own")]);
    expect(extras.tables.sail_auto_pauses).toEqual([expect.objectContaining({ project_id: "z", why: "its own" })]);
  });
});
