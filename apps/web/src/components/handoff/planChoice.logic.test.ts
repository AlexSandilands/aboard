import { taskHandoffPrompt } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  initialPlanChoice,
  isPlanning,
  planPromptMode,
  promptAfterPlanChoice,
  rememberedPlanDepth,
  type PlanChoice,
} from "./planChoice.logic";

const none = { done: 0, total: 0 };
const some = { done: 1, total: 3 };

describe("the planning menu", () => {
  it("starts at the kind last used for a task that needs a plan, and off for one that has it", () => {
    expect(initialPlanChoice({ status: "backlog", progress: none }, "with_user")).toBe("with_user");
    expect(initialPlanChoice({ status: "backlog", progress: some }, "quick")).toBe("quick");
    expect(initialPlanChoice({ status: "planned", progress: none }, "quick")).toBe("quick");
    expect(initialPlanChoice({ status: "planned", progress: some }, "quick")).toBe("off");
  });

  it("is off for an epic, whose tasks carry the plans, and for finished work", () => {
    expect(initialPlanChoice({ kind: "epic", status: "backlog", progress: none }, "quick")).toBe("off");
    expect(initialPlanChoice({ status: "done", progress: none }, "quick")).toBe("off");
  });

  it("falls back to Plan with me for nothing stored, or something unknown", () => {
    expect(rememberedPlanDepth(null)).toBe("with_user");
    expect(rememberedPlanDepth("very_deep")).toBe("with_user");
    expect(rememberedPlanDepth("quick")).toBe("quick");
  });

  it("is planning for both kinds, which is what the model follows", () => {
    expect((["off", "quick", "with_user"] as const).map(isPlanning)).toEqual([false, true, true]);
    expect(planPromptMode("off")).toEqual({ mode: "work" });
    expect(planPromptMode("quick")).toEqual({ mode: "plan", planDepth: "quick" });
  });

  it("swaps the prompt the dialog wrote, and keeps one the user edited", () => {
    const task = { id: "t", number: 1, title: "Fix it" };
    const promptFor = (choice: PlanChoice) =>
      taskHandoffPrompt({ task, boardUrl: "http://x", ...planPromptMode(choice) });
    const prompts = (["off", "quick", "with_user"] as const).map(promptFor);
    expect(new Set(prompts).size).toBe(3);
    expect(promptAfterPlanChoice(promptFor("with_user"), promptFor, "with_user", "quick")).toBe(promptFor("quick"));
    expect(promptAfterPlanChoice(promptFor("quick"), promptFor, "quick", "off")).toBe(promptFor("off"));
    expect(promptAfterPlanChoice("Mine", promptFor, "quick", "off")).toBe("Mine");
  });
});
