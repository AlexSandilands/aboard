import { describe, expect, it } from "vitest";
import { commitMessage } from "./backup.ts";

// What the clone does with a repository is tested with the server that keeps it: cortexBackup/.

describe("commitMessage", () => {
  it("counts task files by change", () => {
    expect(
      commitMessage([
        "M  main/tasks/2026-10/task-1.json",
        "A  home/tasks/2026-10/task-2.json",
        "M  main/events/x.json",
      ]),
    ).toBe("Back up: 1 task changed, 1 added");
    expect(commitMessage(["D  main/tasks/2026-09/task-3.json"])).toBe("Back up: 1 removed");
    expect(commitMessage(["M  main/settings.json"])).toBe("Back up: settings and history");
    // Before folders.
    expect(commitMessage(["A  tasks/2026-10/task-4.json"])).toBe("Back up: 1 added");
  });
});
