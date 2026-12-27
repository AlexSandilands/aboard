import type { BoardEvent, Project, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { MissedEvents } from "./missedEvents.logic";

const task = (id: string, title = id): BoardEvent => ({
  type: "task.upserted",
  task: { id, title } as TaskSummary,
});
const project = (id: string, archivedAt: string | null): BoardEvent => ({
  type: "project.upserted",
  project: { id, archivedAt } as Project,
});

describe("MissedEvents", () => {
  it("keeps the last word on each thing, in the order they were said", () => {
    const missed = new MissedEvents();
    missed.hold(task("a", "one"));
    missed.hold(task("b"));
    missed.hold({ type: "task.detail_changed", taskId: "a" });
    missed.hold(task("a", "two"));
    missed.hold({ type: "task.deleted", taskId: "b" });
    expect(missed.take()).toEqual({
      events: [{ type: "task.detail_changed", taskId: "a" }, task("a", "two"), { type: "task.deleted", taskId: "b" }],
      gap: null,
    });
    expect(missed.take()).toEqual({ events: [], gap: null });
  });

  it("puts a lane that came back before its tasks", () => {
    const missed = new MissedEvents();
    missed.hold(task("a"));
    missed.hold(project("p", "x"));
    missed.hold(project("p", null));
    missed.hold(task("a"));
    expect(missed.take().events).toEqual([project("p", null), task("a")]);
  });

  it("drops what it held once the stream was lost, and remembers the longer gap", () => {
    const missed = new MissedEvents();
    missed.hold(task("a"));
    missed.lost("offline");
    missed.hold(task("b"));
    missed.lost("blink");
    missed.hold(task("c"));
    expect(missed.take()).toEqual({ events: [task("c")], gap: "offline" });
    expect(missed.take().gap).toBeNull();
  });

  it("reads everything again after a restored backup, also when the stream then blinked", () => {
    const missed = new MissedEvents();
    missed.hold({ type: "board.reset" });
    missed.lost("blink");
    missed.lost("blink");
    expect(missed.take()).toEqual({ events: [], gap: "offline" });
  });
});
