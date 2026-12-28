import { describe, expect, it } from "vitest";
import { prAutomationsApply } from "../reviews/prFix.ts";
import { howToStop, mergesUnasked } from "./takeBack.ts";

type Task = Parameters<typeof mergesUnasked>[0] & Parameters<typeof howToStop>[0];
const task = (over: Partial<Task> = {}): Task => ({
  kind: "task",
  manual: false,
  status: "planned",
  archivedAt: null,
  autoMerge: null,
  ...over,
});
const inEpic = { integrationBranch: "epic/2-checkout" };

describe("stopping a task the owner never said yes to", () => {
  it("knows how its pull request may merge without them", () => {
    expect(mergesUnasked(task())).toBeNull();
    expect(mergesUnasked(task({ autoMerge: true }))).toBe("flag");
    // Into the epic's branch it merges with no flag, and turning one off stops nothing.
    expect(mergesUnasked(task({ ...inEpic, autoMerge: true }))).toBe("epic");
    expect(mergesUnasked(task({ ...inEpic, targetBranch: "develop" }))).toBeNull();
  });

  it("moves one that has started back to Backlog, where Sail leaves its pull request alone", () => {
    expect(howToStop(task())).toBe(
      "turn Sail off for it. If it starts first, also move it back to Backlog and stop its thread or session",
    );
    for (const status of ["in_progress", "review"] as const) {
      for (const over of [{}, { autoMerge: true }, inEpic]) {
        const how = howToStop(task({ status, ...over }))!;
        expect(how).toContain("move it back to Backlog so Sail leaves its pull request alone");
        expect(how).toContain("stop its thread or session");
      }
      expect(prAutomationsApply(status)).toBe(true);
    }
    expect(prAutomationsApply("backlog")).toBe(false);
  });

  it("has nothing to stop in a finished or archived one", () => {
    expect(howToStop(task({ status: "done" }))).toBeNull();
    expect(howToStop(task({ archivedAt: "2026-12-28T00:00:00.000Z" }))).toBeNull();
  });
});
