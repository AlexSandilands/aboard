import type { CheckChoice } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { automationUpdate, moveUpdate, sailUpdate } from "./automation.logic";

describe("automationUpdate", () => {
  it("writes both flags for when it checks with the user, so nothing of the choice before is left", () => {
    const flagsFor = (choice: CheckChoice) => automationUpdate({ setting: "check", choice }, false);
    expect(flagsFor("never")).toEqual({ autoMerge: true, mockupFirst: false });
    expect(flagsFor("before_merge")).toEqual({ autoMerge: false, mockupFirst: false });
    expect(flagsFor("mockup_first")).toEqual({ autoMerge: null, mockupFirst: true });
    expect(flagsFor("with_epic")).toEqual({ autoMerge: null, mockupFirst: false });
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
