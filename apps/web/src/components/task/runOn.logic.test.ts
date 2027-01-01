import { describe, expect, it } from "vitest";
import { moveStartBranch, runOnPick } from "./runOn.logic";

describe("a task that started with no machine", () => {
  it("goes there, approved as it was read, only with a pick from a menu opened once it had started", () => {
    const opened = { placing: true, version: "text1.engine" };
    expect(runOnPick(opened, "studio", "text2.studio")).toEqual({
      runOn: "studio",
      handOver: true,
      approving: "text1.studio",
    });
    expect(runOnPick({ placing: true, version: null }, "studio", "text2.studio")).toEqual({
      runOn: "studio",
      handOver: true,
    });
    expect(runOnPick({ ...opened, placing: false }, "studio", "text1.engine")).toEqual({ runOn: "studio" });
  });
});

describe("moving a started task for a session that writes code (#234)", () => {
  it("starts a moved session from the task's open branch, else any it names", () => {
    expect(
      moveStartBranch([
        { name: "old", inactive: true },
        { name: "aboard/7-abc", inactive: false },
      ]),
    ).toBe("aboard/7-abc");
    expect(moveStartBranch([{ name: "old", inactive: true }])).toBe("old");
    expect(moveStartBranch([])).toBeNull();
    expect(moveStartBranch(undefined)).toBeNull();
  });
});
