import { SAIL_START_PLANNED, type BoardDump, type MigrationExtras } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { approvalsFor } from "./bring.ts";
import { fitForCortex, fitMigration } from "./fit.ts";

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
    // Nor one the kept project hasn't set: it goes on as the board has it, which may be off.
    expect(fit([startPlanned("a", "on")]).dump.sail_settings).toEqual([]);
  });

  it("keeps the automatic pauses of the project kept", () => {
    const pause = (projectId: string, why: string) => ({ automation: SAIL_START_PLANNED, project_id: projectId, why });
    const { extras } = fit([], [pause("a", "the other's"), pause("z", "its own")]);
    expect(extras.tables.sail_auto_pauses).toEqual([expect.objectContaining({ project_id: "z", why: "its own" })]);
  });
});

describe("approvals of boards brought in", () => {
  it("keeps none for anyone but the owner, whatever the file says it is", () => {
    for (const kind of ["client", "connector", "runner", "automation", "import", "board"] as const) {
      for (const from of ["cortex", "old-folder"] as const) {
        expect(approvalsFor({ by: { kind, id: "x", name: "X" }, from })).toBe("none");
      }
    }
    const owner = { kind: "owner", id: "browser", name: "Test browser" } as const;
    expect(approvalsFor({ by: owner, from: "cortex" })).toBe("exactly");
    expect(approvalsFor({ by: owner, from: "old-folder" })).toBe("approved");
  });

  const owner = { kind: "owner", id: "browser", name: "Test browser" } as const;
  const approval = (how: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      how,
      by: owner,
      at: "2026-11-01",
      content: "c",
      place: "p",
      drifted: false,
      begun: false,
      ...extra,
    });
  const dump = {
    projects: [],
    tasks: [
      { task: { id: "own", approval_json: approval("own") } },
      {
        task: {
          id: "trusted",
          approval_json: approval("trusted", { trust: { machineId: "m", deviceId: "d", level: "full" } }),
        },
      },
      { task: { id: "waiting", approval_json: null } },
    ],
  } as unknown as BoardDump;
  const fitted = (keepApprovals: "approved" | "exactly" | "none", by: typeof owner = owner) =>
    Object.fromEntries(
      fitForCortex(dump, { by, at: "2026-12-01", keepApprovals }).tasks.map((b) => [
        String(b.task.id),
        b.task.approval_json === null ? null : (JSON.parse(String(b.task.approval_json)) as { how: string }).how,
      ]),
    );

  it("never keeps another server's Trusted machine's approval, which no trust here could take back", () => {
    expect(fitted("exactly")).toEqual({ own: "own", trusted: null, waiting: null });
    expect(fitted("approved")).toEqual({ own: "own", trusted: "moved", waiting: "moved" });
  });

  it("brought in by someone else, every task waits for the owner, whatever the file says", () => {
    expect(fitted("none")).toEqual({ own: null, trusted: null, waiting: null });
  });
});
