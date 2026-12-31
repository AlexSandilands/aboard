import type { ReviewFinding, SkillInfo, TaskDetail, TaskReview } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  findingLocation,
  hasOpenGating,
  notReviewedText,
  reviewBadgeVariant,
  reviewControls,
  skillKey,
  skillOptions,
  sortFindings,
} from "./review.logic";

function finding(label: string, patch: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: label,
    reviewId: "r",
    label,
    severity: "minor",
    file: null,
    line: null,
    title: label,
    body: null,
    suggestion: null,
    status: "open",
    resolutionNote: null,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "",
    ...patch,
  };
}

const review = (findings: ReviewFinding[]): TaskReview => ({
  id: "r",
  taskId: "t",
  round: 1,
  cycle: 1,
  status: "submitted",
  trigger: "move",
  openedBy: "agent",
  reviewer: "agent (reviewer)",
  skill: "aboard-review",
  headSha: null,
  summary: null,
  error: null,
  nudgedAt: null,
  createdAt: "",
  updatedAt: "",
  completedAt: null,
  findings,
});

describe("review logic", () => {
  it("maps states to badge variants", () => {
    const summary = {
      round: 1,
      maxRounds: 3,
      open: { blocking: 0, major: 0, minor: 0, nit: 0 },
      byBoard: false,
      verifiedOnPr: false,
    };
    expect(reviewBadgeVariant({ ...summary, state: "clean" })).toBe("success");
    expect(reviewBadgeVariant({ ...summary, state: "stuck" })).toBe("warning");
    expect(reviewBadgeVariant({ ...summary, state: "failed" })).toBe("error");
    expect(reviewBadgeVariant({ ...summary, state: "pending" })).toBe("info");
    expect(reviewBadgeVariant({ ...summary, state: "fixed" })).toBe("info");
    expect(reviewBadgeVariant({ ...summary, state: "fixed", round: 3 })).toBe("outline");
  });

  it("formats locations", () => {
    expect(findingLocation({ file: "a.ts", line: 3 })).toBe("a.ts:3");
    expect(findingLocation({ file: "a.ts", line: null })).toBe("a.ts");
    expect(findingLocation({ file: null, line: 3 })).toBeNull();
  });

  it("sorts open findings first, the worst before the rest", () => {
    const r = review([
      finding("R1.1", { severity: "nit" }),
      finding("R1.2", { severity: "blocking", status: "fixed" }),
      finding("R1.3", { severity: "major" }),
    ]);
    expect(sortFindings(r.findings).map((f) => f.label)).toEqual(["R1.3", "R1.1", "R1.2"]);
    expect(hasOpenGating(r.findings)).toBe(true);
    expect(hasOpenGating([finding("x", { severity: "blocking", status: "wont_fix" })])).toBe(false);
  });

  it("lists built-in, discovered and missing configured skills", () => {
    const found: SkillInfo[] = [
      {
        source: "global",
        name: "review-loop",
        description: null,
        path: "~/.claude/skills/review-loop/SKILL.md",
        root: "The board's skills",
      },
    ];
    const missing = { source: "project" as const, name: "old", path: "/w/.claude/skills/old/SKILL.md" };
    const options = skillOptions(found, missing, { inheritLabel: "Default" });
    expect(options.map((o) => [o.value, o.detail])).toEqual([
      ["inherit", ""],
      ["builtin", "Built in"],
      ["skill:review-loop", "The board's skills"],
      ["skill:old", "Not found"],
    ]);
    expect(skillKey(null)).toBe("inherit");
    expect(skillKey({ source: "builtin" })).toBe("builtin");
    expect(skillOptions(found, { source: "builtin" }).map((o) => o.value)).toEqual(["builtin", "skill:review-loop"]);
  });

  it("picks a skill by its name, whatever path it was saved with", () => {
    const found: SkillInfo[] = [
      {
        source: "global",
        name: "Review-Loop",
        description: null,
        path: "~/.claude/skills/Review-Loop/SKILL.md",
        root: "The board's skills",
      },
      {
        source: "global",
        name: "review-loop",
        description: null,
        path: "/h/.codex/skills/review-loop/SKILL.md",
        root: "~/.codex/skills on mac",
      },
    ];
    // Saved before the board held its skills, with the file's path on the user's computer.
    const saved = {
      source: "global" as const,
      name: "review-loop",
      path: "/home/me/.claude/skills/review-loop/SKILL.md",
    };
    const options = skillOptions(found, saved);
    expect(options.map((o) => o.value)).toEqual(["builtin", "skill:review-loop"]);
    expect(options.find((o) => o.value === skillKey(saved))?.detail).toBe("The board's skills");
  });

  it("offers Run local review only while a machine holds the task, and no new round to a closed or manual one", () => {
    const hold: TaskDetail["hold"] = { machineId: "m1", machineName: "engine", since: "" };
    const base = { kind: "task" as const, manual: false, resolution: null, hold: null, reviews: [] };
    expect(reviewControls(base)).toEqual({ copyPrompt: true, runReview: false, runBusy: false, settings: true });
    expect(reviewControls({ ...base, hold })).toMatchObject({ runReview: true, runBusy: false });
    const waiting = { ...review([]), status: "pending" as const };
    expect(reviewControls({ ...base, hold, reviews: [waiting] }).runBusy).toBe(true);
    expect(reviewControls({ ...base, hold, resolution: "completed" })).toMatchObject({
      runReview: true,
      settings: false,
    });
    expect(reviewControls({ ...base, hold, manual: true })).toEqual({
      copyPrompt: false,
      runReview: false,
      runBusy: false,
      settings: false,
    });
  });

  it("offers an epic nothing: only its pull request is reviewed", () => {
    const hold: TaskDetail["hold"] = { machineId: "m1", machineName: "engine", since: "" };
    const epic = { kind: "epic" as const, manual: false, resolution: null, hold, reviews: [] };
    expect(reviewControls(epic)).toMatchObject({ copyPrompt: false, runReview: false, settings: false });
  });

  it("says how a first round opens", () => {
    expect(notReviewedText(true, false)).toContain("opens when the task moves to Review");
    expect(notReviewedText(false, true)).toContain("run a local review now");
    expect(notReviewedText(false, false)).toContain("once a machine has the task");
  });
});
