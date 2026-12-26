import { describe, expect, it } from "vitest";
import {
  BUILTIN_REVIEW_SKILL_BODY,
  reviewFixInstructions,
  reviewLoopInstructions,
  reviewerBrief,
} from "./reviewPrompt.ts";

const task = { number: 7, title: "Add exports" };

describe("review prompts", () => {
  it("inlines the built-in skill and the board's, and names a machine's own", () => {
    const builtin = reviewerBrief({ task, round: 2, skill: { source: "builtin" } });
    expect(builtin).toContain('submit_review(task: "#7", round: 2');
    expect(builtin).toContain("# Local review");

    const board = reviewerBrief({
      task,
      round: 1,
      skill: { source: "board", name: "review-loop", body: "# Review loop\n\nRead every line." },
    });
    expect(board).toContain('follow the skill "review-loop":\n\n# Review loop\n\nRead every line.');
    expect(board).not.toContain("# Local review");

    const own = reviewerBrief({ task, round: 1, skill: { source: "machine", name: "pr-review" } });
    expect(own).toContain('follow your skill "pr-review", in your skills folder');
    expect(own).not.toContain("# Local review");
  });

  it("names the branch the work goes into, whatever the skill compares with", () => {
    const brief = (over: object) =>
      reviewerBrief({ task: { ...task, ...over }, round: 1, skill: { source: "board", name: "mine", body: "x" } });
    expect(brief({})).not.toContain("This work goes into");
    expect(brief({ targetBranch: "develop" })).toContain(
      "This work goes into `develop`: read the diff from `git merge-base HEAD origin/develop`",
    );
    expect(brief({ integrationBranch: "epic/3-x" })).toContain("git merge-base HEAD origin/epic/3-x");
    expect(brief({ projectTargetBranch: "next" })).toContain("git merge-base HEAD origin/next");
  });

  it("tells the implementer to leave a Needs a person finding to the user, in the loop and after a board round", () => {
    const loop = reviewLoopInstructions({ task, round: 1, cycleRound: 1, maxRounds: 3, skill: { source: "builtin" } });
    const fix = reviewFixInstructions({ task, round: 1, cycleRound: 1, maxRounds: 3 });
    for (const text of [loop, fix]) {
      expect(text).toContain('A finding titled "Needs a person: …" is for the user to settle, not you');
      expect(text).toContain("mark it wont_fix with a note that it waits for the user");
    }
    // And the reviewer accepts that answer instead of raising it again.
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain(
      'a "won\'t fix" on a "Needs a person" finding that says it waits for the user',
    );
  });

  it("tells the implementer to loop with fresh reviewers and open the PR last", () => {
    const text = reviewLoopInstructions({ task, round: 1, cycleRound: 1, maxRounds: 3, skill: { source: "builtin" } });
    expect(text).toContain("round 1 is open, up to 3 rounds");
    expect(text).toContain('start_review("#7")');
    expect(text).not.toContain("open the pull request now");
    expect(text.indexOf("open the pull request")).toBeGreaterThan(text.indexOf("resolve_finding"));
    expect(text).toContain("unless the user asked you not to");
    expect(text).toContain("Reviewer brief:");
  });

  it("names the reviewer's model in step 1 only when one is set", () => {
    const base = { task, round: 1, cycleRound: 1, maxRounds: 3, skill: { source: "builtin" } } as const;
    const modelLine = "Run the reviewer on the deep tier: pick that model if your harness lets you, else use your own.";
    const step1 = (text: string) => text.split("\n").find((l) => l.startsWith("1. "));
    expect(step1(reviewLoopInstructions({ ...base, modelLine }))).toContain(
      `give it the brief below. ${modelLine} Wait for it to finish`,
    );
    for (const none of [{}, { modelLine: null }]) {
      expect(step1(reviewLoopInstructions({ ...base, ...none }))).toContain("brief below. Wait for it to finish");
    }
  });

  it("ends the fix prompt with opening the PR, also after the last round", () => {
    for (const cycleRound of [1, 3]) {
      const text = reviewFixInstructions({ task, round: cycleRound, cycleRound, maxRounds: 3 });
      expect(text.trim().split("\n").at(-1)).toContain("always open the pull request");
    }
  });

  it("counts the round limit per cycle, not across the task's history", () => {
    const text = reviewLoopInstructions({ task, round: 4, cycleRound: 1, maxRounds: 3, skill: { source: "builtin" } });
    expect(text).toContain("round 4 (1 of this review) is open, up to 3 rounds");
    expect(reviewFixInstructions({ task, round: 4, cycleRound: 1, maxRounds: 3 })).toContain('start_review("#7")');
    expect(reviewFixInstructions({ task, round: 6, cycleRound: 3, maxRounds: 3 })).toContain(
      "That was the last review round",
    );
  });
});

describe("built-in review skill", () => {
  it("has round 1 find everything and later rounds check the fixes and what changed", () => {
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain("**Round 1 is the only full review.**");
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain(
      "**A later round checks the fixes and what changed since the last one.**",
    );
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain("**A blocking or major defect needs a realistic way to happen:**");
    expect(BUILTIN_REVIEW_SKILL_BODY).not.toContain("problems nobody has raised yet");
  });

  it("has the reviewer open a UI task's screenshots and flag missing or bad ones", () => {
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain("open every one and look at it");
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain("**Screenshots (UI tasks):**");
    expect(BUILTIN_REVIEW_SKILL_BODY).toContain("Raise a **major**");
  });
});
