import { describe, expect, it } from "vitest";
import { howToStop, mergesUnasked } from "./takeBack.ts";

type Task = Parameters<typeof howToStop>[0];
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

  it("turns Sail off only where that stops something, and names the agent and the merge apart", () => {
    expect(howToStop(task())).toBe("turn Sail off for it, or stop its thread or session if it has started");
    expect(howToStop(task({ status: "in_progress" }))).toContain("stop its thread or session");
    expect(howToStop(task({ status: "in_progress", autoMerge: true }))).toContain("turn auto-merge off");
    expect(howToStop(task({ ...inEpic }))).toContain("keep it out of Review");
    for (const over of [{ autoMerge: true }, inEpic, {}]) {
      expect(howToStop(task({ status: "review", ...over }))).not.toContain("Sail");
    }
    expect(howToStop(task({ status: "review", autoMerge: true }))).toContain("turn auto-merge off");
    expect(howToStop(task({ status: "review", ...inEpic }))).toContain("move it out of Review");
  });

  it("has nothing to stop in a finished or archived one", () => {
    expect(howToStop(task({ status: "done" }))).toBeNull();
    expect(howToStop(task({ archivedAt: "2026-12-28T00:00:00.000Z" }))).toBeNull();
  });
});
