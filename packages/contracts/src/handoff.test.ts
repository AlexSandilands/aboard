import { describe, expect, it } from "vitest";
import { sessionWritesCode, taskHandoffPrompt } from "./handoff.ts";
import type { TaskSummary } from "./schemas.ts";

const task = { id: "abc-123", number: 9, title: "Hand tasks to agents" };

describe("a target branch in the prompts", () => {
  const work = (target: Partial<TaskSummary>) =>
    taskHandoffPrompt({ task: { ...task, kind: "task", ...target }, boardUrl: "http://x", mode: "work" });

  it("says where the work starts and where its pull request goes, and what decided it", () => {
    const own = work({ targetBranch: "release/2.1", projectTargetBranch: "develop" });
    expect(own).toContain("This task's target branch is `release/2.1`: start from `origin/release/2.1`");
    expect(own).toContain("`gh pr create --base release/2.1`");
    expect(own).not.toContain("develop");
    expect(work({ projectTargetBranch: "develop" })).toContain("This project's work goes into `develop`: start from");
    expect(work({})).not.toContain("--base");
  });
});

describe("integration branch delivery in the prompts", () => {
  const inEpic = {
    ...task,
    kind: "task" as const,
    parent: { id: "e", number: 4, title: "Checkout" },
    integrationBranch: "epic/4-checkout",
  };

  it("tells work sessions and subagents to branch from the epic's branch and open their PR against it", () => {
    for (const prompt of [
      taskHandoffPrompt({ task: inEpic, boardUrl: "http://x", mode: "work" }),
      taskHandoffPrompt({ task: inEpic, boardUrl: "http://x", mode: "work", subagent: true }),
    ]) {
      expect(prompt).toContain("epic #4, which is delivered through the integration branch `epic/4-checkout`");
      expect(prompt).toContain("gh pr create --base epic/4-checkout");
      expect(prompt).toContain("don't merge it yourself");
    }
    expect(taskHandoffPrompt({ task: inEpic, boardUrl: "http://x", mode: "plan" })).not.toContain("epic/4-checkout");
    expect(taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work" })).not.toContain("integration branch");
  });
});

describe("which sessions write code (ADR 0020)", () => {
  it("is work and fixing a PR; planning, a follow-up and an epic's orchestrating session write none", () => {
    expect(sessionWritesCode("work")).toBe(true);
    expect(sessionWritesCode("fix")).toBe(true);
    expect(sessionWritesCode("plan")).toBe(false);
    expect(sessionWritesCode("followup")).toBe(false);
    expect(sessionWritesCode("orchestrate")).toBe(false);
  });
});
