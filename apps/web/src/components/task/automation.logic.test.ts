import type { CheckChoice } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { automationUpdate, mayState, moveUpdate, sailUpdate } from "./automation.logic";

describe("mayState", () => {
  it("reads Default as off for start, and follows the board for review", () => {
    const none = { sail: null, autoReview: null };
    expect(mayState(none, false)).toEqual({ start: false, review: false });
    expect(mayState(none, true)).toEqual({ start: false, review: true });
  });

  it("shows an explicit On as on and an explicit Off as off", () => {
    expect(mayState({ sail: true, autoReview: false }, true)).toEqual({ start: true, review: false });
    expect(mayState({ sail: false, autoReview: null }, false)).toEqual({ start: false, review: false });
  });
});

describe("automationUpdate", () => {
  it("turns start on, and off back to Default", () => {
    expect(automationUpdate({ setting: "may", flag: "start", on: true }, false)).toEqual({ sail: true });
    expect(automationUpdate({ setting: "may", flag: "start", on: false }, false)).toEqual({ sail: null });
  });

  it("writes both flags for when it checks with the user, so nothing of the choice before is left", () => {
    const flagsFor = (choice: CheckChoice) => automationUpdate({ setting: "check", choice }, false);
    expect(flagsFor("never")).toEqual({ autoMerge: true, mockupFirst: false });
    expect(flagsFor("before_merge")).toEqual({ autoMerge: false, mockupFirst: false });
    expect(flagsFor("mockup_first")).toEqual({ autoMerge: null, mockupFirst: true });
    expect(flagsFor("with_epic")).toEqual({ autoMerge: null, mockupFirst: false });
  });

  it("stores review only when it differs from the board's setting", () => {
    expect(automationUpdate({ setting: "may", flag: "review", on: true }, false)).toEqual({ autoReview: true });
    expect(automationUpdate({ setting: "may", flag: "review", on: false }, false)).toEqual({ autoReview: null });
    expect(automationUpdate({ setting: "may", flag: "review", on: false }, true)).toEqual({ autoReview: false });
    expect(automationUpdate({ setting: "may", flag: "review", on: true }, true)).toEqual({ autoReview: null });
  });

  it("writes one operation's pick, leaving the task's others alone", () => {
    expect(
      automationUpdate({ setting: "operationModel", op: "prFix", choice: { model: { tier: "deep" } } }, false),
    ).toEqual({
      operationModels: { prFix: { model: { tier: "deep" } } },
    });
    expect(automationUpdate({ setting: "operationModel", op: "taskRun", choice: null }, false)).toEqual({
      operationModels: { taskRun: null },
    });
  });

  it("writes the other settings to their own fields", () => {
    expect(automationUpdate({ setting: "reviewModel", model: { tier: "deep" } }, false)).toEqual({
      reviewModel: { tier: "deep" },
    });
    expect(automationUpdate({ setting: "reviewModel", model: null }, false)).toEqual({ reviewModel: null });
  });
});

describe("what the owner's Sail-on and move into Planned approve", () => {
  const waiting = { gate: { version: "text.engine" } };
  const approved = { gate: { version: null } };

  it("sends the version the owner saw with Sail on, and nothing with Sail off", () => {
    expect(sailUpdate(waiting, true)).toEqual({
      sail: true,
      approving: "text.engine",
    });
    expect(sailUpdate(waiting, false)).toEqual({ sail: null });
    expect(sailUpdate(approved, true)).toEqual({ sail: true });
    // The panel's switch goes through the same.
    expect(automationUpdate({ setting: "may", flag: "start", on: true }, false, waiting)).toEqual({
      sail: true,
      approving: "text.engine",
    });
    expect(automationUpdate({ setting: "check", choice: "never" }, false, waiting)).not.toHaveProperty("approving");
  });

  it("sends it with a move into Planned only", () => {
    expect(moveUpdate(waiting, "planned")).toEqual({
      status: "planned",
      approving: "text.engine",
    });
    expect(moveUpdate(waiting, "backlog")).toEqual({ status: "backlog" });
    expect(moveUpdate(waiting, "in_progress")).toEqual({
      status: "in_progress",
    });
    expect(moveUpdate(approved, "planned")).toEqual({ status: "planned" });
    // A reorder inside Planned isn't a move into it.
    expect(moveUpdate({ ...waiting, status: "planned" }, "planned")).toEqual({ status: "planned" });
  });

  it("gives each card of a bulk move its own version", () => {
    const cards = [{ gate: { version: "a.engine" } }, { gate: { version: "b.laptop" } }, approved];
    expect(cards.map((card) => moveUpdate(card, "planned"))).toEqual([
      { status: "planned", approving: "a.engine" },
      { status: "planned", approving: "b.laptop" },
      { status: "planned" },
    ]);
    expect(cards.map((card) => sailUpdate(card, true).approving)).toEqual(["a.engine", "b.laptop", undefined]);
  });
});
