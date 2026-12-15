import { describe, expect, it } from "vitest";
import { MERGE_BUSY_UNCHECKED, mergeBusyWarning, mergeDialogCopy, mergeRepoKey } from "./merge.logic";

describe("mergeRepoKey", () => {
  it("keys by host and repo, case-insensitively", () => {
    expect(mergeRepoKey({ host: "github.com", repo: "Acme/App", number: 1 })).toBe("github.com/acme/app");
    expect(mergeRepoKey({ host: "ghe.example.com", repo: "acme/app", number: 2 })).toBe("ghe.example.com/acme/app");
  });
});

describe("merging a busy task", () => {
  it("asks to merge anyway, after saying what is at work and what merging now means", () => {
    expect(mergeDialogCopy("merge").confirm).toBe("Merge");
    expect(mergeDialogCopy("merge", true).confirm).toBe("Merge anyway");
    expect(mergeBusyWarning("An agent is at work on #4 on engine")).toBe(
      "An agent is at work on #4 on engine. Merging now finishes the task under it: whatever it does next won't be in this pull request.",
    );
  });

  it("says so when it couldn't check, rather than letting the merge look safe", () => {
    expect(mergeBusyWarning(MERGE_BUSY_UNCHECKED)).toBe(
      "Couldn't check whether anything is at work on the task. If an agent or a Sail run is, merging now finishes the task under it.",
    );
  });
});
