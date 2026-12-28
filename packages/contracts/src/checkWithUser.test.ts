import { describe, expect, it } from "vitest";
import { mergesUnasked } from "./access/takeBack.ts";
import {
  checkChoice,
  checkChoices,
  checkFlags,
  hasCheckChoice,
  hasPickStep,
  isCheckChosen,
  PICK_STEP,
  pickIsMade,
  waitsForPick,
} from "./checkWithUser.ts";
import { orchestrateNeedsLooking } from "./sail/sail.ts";

const inEpic = { integrationBranch: "epic/2-checkout" };
const plan = (...titles: string[]) =>
  ({ phases: [{ steps: titles.map((title) => ({ title })) }] }) as Parameters<typeof hasPickStep>[0];

describe("when a task checks with the user", () => {
  it("reads the two flags as one choice, and writes them back", () => {
    expect(checkChoice({})).toBe("before_merge");
    expect(checkChoice({ autoMerge: false })).toBe("before_merge");
    for (const choice of ["never", "before_merge", "mockup_first"] as const) {
      expect(checkChoice(checkFlags(choice))).toBe(choice);
      const { autoMerge, mockupFirst } = checkFlags(choice);
      expect(autoMerge === true && mockupFirst).toBe(false);
      expect(mergesUnasked({ autoMerge })).toBe(choice === "never" ? "flag" : null);
      expect(isCheckChosen(checkFlags(choice))).toBe(true);
    }
    expect(isCheckChosen({ autoMerge: null, mockupFirst: false })).toBe(false);
    expect(isCheckChosen(checkFlags("with_epic"))).toBe(false);
  });

  it("offers a task that goes into its epic's branch only what holds there", () => {
    expect(checkChoices({})).toEqual(["never", "before_merge", "mockup_first"]);
    expect(checkChoices(inEpic)).toEqual(["with_epic", "mockup_first"]);
    // Sail merges it there whatever auto-merge says.
    expect(checkChoice(inEpic)).toBe("with_epic");
    expect(checkChoice({ ...inEpic, autoMerge: true })).toBe("with_epic");
    expect(checkChoice({ ...inEpic, mockupFirst: true })).toBe("mockup_first");
    // One with a target of its own doesn't go with the epic.
    expect(checkChoice({ ...inEpic, targetBranch: "develop", autoMerge: true })).toBe("never");
    expect(checkChoices({ ...inEpic, targetBranch: "develop" })).toHaveLength(3);
  });

  it("gives epics and tasks for a person no choice", () => {
    expect(hasCheckChoice({ kind: "task", manual: false })).toBe(true);
    expect(hasCheckChoice({ kind: "epic" })).toBe(false);
    expect(hasCheckChoice({ kind: "task", manual: true })).toBe(false);
  });

  it("tells a stop for the pick from a stall, so Orchestrate looks at the one and not at the other", () => {
    const at = (title: string, status: "blocked" | "in_progress" = "blocked", mockupFirst = true) => ({
      status: "in_progress" as const,
      mockupFirst,
      currentStep: { id: "s", title, phaseTitle: "Mockup", status, index: "1.2" },
      archivedAt: null,
      attention: [],
      autoMerge: null,
      manual: false,
      links: [],
    });
    expect(waitsForPick(at(PICK_STEP))).toBe(true);
    expect(orchestrateNeedsLooking(at(PICK_STEP))).toBe(false);
    for (const task of [at("Install the tool"), at(PICK_STEP, "in_progress"), at(PICK_STEP, "blocked", false)]) {
      expect(waitsForPick(task)).toBe(false);
      expect(orchestrateNeedsLooking(task)).toBe(true);
    }
  });

  it("knows the step at which the user picks", () => {
    for (const title of [
      PICK_STEP,
      "Wait for the user to choose",
      "Get the user's pick",
      "Wait for the owner's choice",
      "User chooses one of the mockups",
      "Owner's choice of direction",
    ]) {
      expect(hasPickStep(plan("Draw it", title))).toBe(true);
    }
    expect(hasPickStep(plan("Pick up the config from disk", "Draw three versions", "Save the user"))).toBe(false);
    expect(hasPickStep(plan())).toBe(false);
    expect(pickIsMade(plan(PICK_STEP))).toBe(false);
    expect(pickIsMade(plan("Draw it"))).toBe(false);
    const picked = plan("Draw it", PICK_STEP);
    picked.phases[0]!.steps[1]!.status = "done";
    expect(pickIsMade(picked)).toBe(true);
  });

  it("doesn't take a build step for it, also once the pick is made", () => {
    for (const title of [
      "Build the picked version",
      "Build the panel from the picked design",
      "Let the user choose the theme in Settings",
      "Store the user's choice",
      "Remember the user's chosen slot",
    ]) {
      expect(hasPickStep(plan("Draw it", title))).toBe(false);
      const building = plan(PICK_STEP, title);
      building.phases[0]!.steps[0]!.status = "done";
      expect(pickIsMade(building)).toBe(true);
      const currentStep = { id: "s", title, phaseTitle: "Build", status: "blocked" as const, index: "2.1" };
      expect(waitsForPick({ status: "in_progress", mockupFirst: true, currentStep })).toBe(false);
    }
    // One that does read like it leaves the step titled so to say it.
    const both = plan("Let the user pick a design in Settings", PICK_STEP);
    both.phases[0]!.steps[1]!.status = "done";
    expect(pickIsMade(both)).toBe(true);
  });
});
