import type { NotStarting, TaskDetail } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { asksWhyNotStarting, notStartingHelp } from "./notStarting.logic";

describe("asksWhyNotStarting", () => {
  const task = (over: object = {}) =>
    ({ kind: "task", manual: false, archivedAt: null, status: "planned", sail: true, ...over }) as TaskDetail;

  it("asks of a planned task flagged for Sail", () => {
    expect(asksWhyNotStarting(task())).toBe(true);
  });

  it.each([
    { status: "backlog" },
    { status: "in_progress" },
    { sail: null },
    { sail: false },
    { manual: true },
    { kind: "epic" },
    { archivedAt: "2026-11-03T10:00:00.000Z" },
    // The panel says so already.
    { gate: { needed: true } },
  ])("doesn't of one with %o", (over) => {
    expect(asksWhyNotStarting(task(over))).toBe(false);
  });
});

describe("notStartingHelp", () => {
  const help = (why: Partial<NotStarting>) => notStartingHelp({ reason: "it is", ...why } as NotStarting);

  it("opens the setting that holds the task back", () => {
    expect(help({ about: "sail", setting: "pause_sail" }).action).toMatchObject({
      label: "Open Pause Sail",
      target: "sail.automations.pause-sail",
    });
    expect(help({ about: "sail", setting: "start_planned" }).action).toMatchObject({
      label: "Open Start planned tasks",
      target: "sail.automations.start_planned",
    });
  });

  it("retries an attempt that failed, and says how to start over after one that didn't", () => {
    expect(help({ about: "attempt", runId: "r1" })).toEqual({
      text: null,
      action: { kind: "retry", label: "Try again", runId: "r1" },
    });
    expect(help({ about: "attempt" })).toEqual({ text: expect.stringContaining("to Backlog and back"), action: null });
  });

  it("offers to unlink only an agent the board can't tell is done, never one at work", () => {
    expect(help({ about: "unsure", linkId: "l1" }).action).toEqual({
      kind: "unlink",
      label: "Unlink it",
      linkId: "l1",
    });
    expect(help({ about: "working" })).toEqual({ text: "Sail starts the task once that is done.", action: null });
  });

  it("adds nothing where the reason says it all", () => {
    expect(help({ about: "machine" })).toEqual({ text: null, action: null });
    expect(help({ about: "task" })).toEqual({ text: null, action: null });
    expect(help({ about: "room" })).toEqual({ text: "Sail starts the task once there is room.", action: null });
  });
});
