import { describe, expect, it } from "vitest";
import { renamedDump } from "./legacyNames.ts";

// What Autopilot wrote, read after its rename to Sail (docs/decisions/0024). A change log entry's side is in
// workingCopies.test.ts.

describe("names from before the rename", () => {
  it("puts a dump's renamed tables right and leaves their rows to the migration", () => {
    const rows = [{ scope_kind: "board", automation: "fix_prs" }];
    expect(
      renamedDump({
        manifest: { schemaVersion: "068_x", counts: { autopilot_settings: 1, task_events: 2, tasks: 3 } },
        autopilot_settings: rows,
        tasks: [{ task: { autopilot: 1 } }],
        task_events: [],
      }),
    ).toEqual({
      manifest: { schemaVersion: "068_x", counts: { sail_settings: 1, logbook_entries: 2, tasks: 3 } },
      sail_settings: rows,
      tasks: [{ task: { autopilot: 1 } }],
      logbook_entries: [],
    });
    expect(renamedDump("nonsense")).toBe("nonsense");
  });
});
