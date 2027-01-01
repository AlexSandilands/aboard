import { describe, expect, it } from "vitest";
import { MERGE_BUSY_UNCHECKED, mergeBusyWarning } from "./merge.logic";

describe("merging a busy task", () => {
  it("says so when it couldn't check, rather than letting the merge look safe", () => {
    expect(mergeBusyWarning(MERGE_BUSY_UNCHECKED)).toBe(
      "Couldn't check whether anything is at work on the task. If an agent or a Sail run is, merging now finishes the task under it.",
    );
  });
});
