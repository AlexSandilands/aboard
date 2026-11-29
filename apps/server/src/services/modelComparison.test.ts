import { describe, expect, it } from "vitest";
import type { StatusStay } from "./activity.ts";
import {
  compareModels,
  labelPhase,
  linkPhase,
  recordedModel,
  runPhase,
  statusAt,
  statusPhase,
  type ComparedTask,
  type PhaseSpend,
} from "./modelComparison.ts";

const spend = (phase: PhaseSpend["phase"], model: string | null, costUsd: number | null, tokens = 100): PhaseSpend => ({
  phase,
  model,
  costUsd,
  tokens,
});

const task = (over: Partial<ComparedTask>): ComparedTask => ({
  tier: "standard",
  recordedBuildModel: null,
  builtByAutopilot: false,
  spend: [],
  inProgressToDoneMs: null,
  reviewRounds: 0,
  seriousFindings: 0,
  sentBack: false,
  fixAttempts: 0,
  ...over,
});

describe("phases", () => {
  it("puts runs in a phase by what they were for", () => {
    expect(runPhase("start_planned")).toBe("build");
    expect(runPhase("review_prs")).toBe("review");
    expect(runPhase("review")).toBe("review");
    expect(runPhase("fix_prs")).toBe("fixes");
    for (const other of ["import", "ask", "checklist", "custom:triage", "improve_automations"]) {
      expect(runPhase(other)).toBe("other");
    }
    // Task sessions carry on the work, so the task's status decides.
    expect(runPhase("task_sessions")).toBeNull();
  });

  it("puts linked sessions in a phase by the task's status, Done counting as review", () => {
    expect(statusPhase("backlog")).toBe("plan");
    expect(statusPhase("planned")).toBe("plan");
    expect(statusPhase("in_progress")).toBe("build");
    expect(statusPhase("review")).toBe("review");
    expect(statusPhase("done")).toBe("review");
  });

  it("reads where a task was at a moment, a move at that instant included", () => {
    const stays: StatusStay[] = [
      { status: "planned", since: "2026-10-01T09:00:00.000Z", until: "2026-10-02T09:00:00.000Z" },
      { status: "in_progress", since: "2026-10-02T09:00:00.000Z", until: "2026-10-03T09:00:00.000Z" },
      { status: "done", since: "2026-10-03T09:00:00.000Z", until: null },
    ];
    expect(statusAt(stays, "2026-10-01T12:00:00.000Z")).toBe("planned");
    expect(statusAt(stays, "2026-10-02T09:00:00.000Z")).toBe("in_progress");
    expect(statusAt(stays, "2026-10-05T09:00:00.000Z")).toBe("done");
  });

  it("counts a session linked while Planned as the build when the task went In Progress within minutes", () => {
    const stays: StatusStay[] = [
      { status: "planned", since: "2026-10-01T09:00:00.000Z", until: "2026-10-02T09:10:00.000Z" },
      { status: "in_progress", since: "2026-10-02T09:10:00.000Z", until: null },
    ];
    // Linked at pickup, ten minutes before the move.
    expect(linkPhase(stays, "2026-10-02T09:00:00.000Z")).toBe("build");
    // Linked the day before: planning.
    expect(linkPhase(stays, "2026-10-01T12:00:00.000Z")).toBe("plan");
    expect(linkPhase(stays, "2026-10-02T10:00:00.000Z")).toBe("build");
  });

  it("lets a label decide only for a session that began before the work did, a fix session whenever it began", () => {
    const stays: StatusStay[] = [
      { status: "planned", since: "2026-10-01T09:00:00.000Z", until: "2026-10-02T09:00:00.000Z" },
      { status: "in_progress", since: "2026-10-02T09:00:00.000Z", until: "2026-10-03T09:00:00.000Z" },
      { status: "review", since: "2026-10-03T09:00:00.000Z", until: null },
    ];
    expect(linkPhase(stays, "2026-10-01T10:00:00.000Z", "Implementing #12")).toBe("build");
    expect(linkPhase(stays, "2026-10-01T10:00:00.000Z", "Planning #12")).toBe("plan");
    // Reworking in Review is review, whatever the session calls itself.
    expect(linkPhase(stays, "2026-10-03T10:00:00.000Z", "Implementing #12")).toBe("review");
    expect(linkPhase(stays, "2026-10-03T10:00:00.000Z", "Fixing the PR of #12")).toBe("fixes");
  });

  it("reads the phase from the labels the board gives the sessions it starts", () => {
    expect(labelPhase("Planning #12")).toBe("plan");
    expect(labelPhase("Implementing #E7")).toBe("build");
    expect(labelPhase("Orchestrating #3")).toBe("build");
    expect(labelPhase("Fixing the PR of #12")).toBe("fixes");
    expect(labelPhase("Follow-up on #12")).toBe("review");
    expect(labelPhase("Codex second pass")).toBeNull();
    expect(labelPhase(null)).toBeNull();
  });

  it("takes a run's recorded model only when it names a generation", () => {
    expect(recordedModel("Anthropic/Claude-Opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(recordedModel("gpt-5.6-codex")).toBe("gpt-5.6-codex");
    expect(recordedModel("opus")).toBeNull();
    expect(recordedModel("inherit")).toBeNull();
    expect(recordedModel(null)).toBeNull();
  });
});

describe("compareModels", () => {
  it("groups by tier and build model, the recorded model first, else the build phase's top spender", () => {
    const result = compareModels([
      task({
        recordedBuildModel: "claude-sonnet-5-5",
        builtByAutopilot: true,
        spend: [spend("build", "claude-opus-5-5", 9), spend("plan", "claude-opus-5-5", 1)],
      }),
      task({ spend: [spend("build", "claude-sonnet-5-5", 2), spend("build", "claude-haiku-5-5", 1)] }),
      task({ tier: "deep", spend: [spend("build", "claude-opus-5-5", 4)] }),
      task({ tier: null, spend: [spend("build", "claude-opus-5-5", 4)] }),
    ]);
    expect(result.byBuild.map((g) => [g.tier, g.buildModel, g.tasks])).toEqual([
      ["standard", "claude-sonnet-5-5", 2],
      ["deep", "claude-opus-5-5", 1],
      [null, "claude-opus-5-5", 1],
    ]);
    expect(result.skipped).toBe(0);
  });

  it("splits a build group by plan model when grouped by pair, and leaves out tasks with no build phase", () => {
    const result = compareModels([
      task({ spend: [spend("plan", "claude-opus-5-5", 1), spend("build", "claude-sonnet-5-5", 2)] }),
      task({ spend: [spend("plan", "claude-sonnet-5-5", 1), spend("build", "claude-sonnet-5-5", 2)] }),
      task({ spend: [spend("build", "claude-sonnet-5-5", 2)] }),
      // Planned and reviewed, never built here.
      task({ spend: [spend("plan", "claude-opus-5-5", 1), spend("review", "claude-opus-5-5", 1)] }),
    ]);
    expect(result.byBuild).toHaveLength(1);
    expect(result.byBuild[0]!.planModel).toBeNull();
    expect(result.byPlanAndBuild.map((g) => [g.planModel, g.buildModel, g.tasks])).toEqual([
      ["claude-opus-5-5", "claude-sonnet-5-5", 1],
      ["claude-sonnet-5-5", "claude-sonnet-5-5", 1],
      [null, "claude-sonnet-5-5", 1],
    ]);
    expect(result.skipped).toBe(1);
  });

  it("gives the median whole cost, the mean per phase with each model's share, and the work metrics", () => {
    const [g] = compareModels([
      task({
        spend: [
          spend("plan", "claude-opus-5-5", 2),
          spend("build", "claude-sonnet-5-5", 4),
          spend("review", "gpt-5.6-codex", 3),
          spend("review", "claude-opus-5-5", 1),
          spend("other", "claude-haiku-5-5", 0.5),
        ],
        inProgressToDoneMs: 1000,
        reviewRounds: 2,
        seriousFindings: 3,
        sentBack: true,
        fixAttempts: 2,
      }),
      task({ spend: [spend("build", "claude-sonnet-5-5", 2)], inProgressToDoneMs: 3000, reviewRounds: 1 }),
      // Unpriced: a build phase, but no cost of its own to take a median of.
      task({ spend: [spend("build", "claude-sonnet-5-5", null)], inProgressToDoneMs: null }),
    ]).byBuild;
    expect(g).toMatchObject({
      tier: "standard",
      buildModel: "claude-sonnet-5-5",
      tasks: 3,
      medianCostUsd: (10.5 + 2) / 2,
      inProgressToDoneMs: 2000,
      reviewRoundsPerTask: 1,
      seriousFindingsPerTask: 1,
      sentBackShare: 1 / 3,
      fixAttemptsPerTask: 2 / 3,
    });
    expect(g!.phases.build).toEqual({ meanCostUsd: 2, models: [{ model: "claude-sonnet-5-5", share: 1 }] });
    expect(g!.phases.review).toEqual({
      meanCostUsd: 4 / 3,
      models: [
        { model: "gpt-5.6-codex", share: 0.75 },
        { model: "claude-opus-5-5", share: 0.25 },
      ],
    });
    expect(g!.phases.fixes).toEqual({ meanCostUsd: 0, models: [] });
    expect(g!.phases.other.meanCostUsd).toBeCloseTo(0.5 / 3);
  });

  it("names an unpriced build model by its tokens", () => {
    const [g] = compareModels([
      task({ spend: [spend("build", "glm-4.6", null, 900), spend("build", "local-model", null, 100)] }),
    ]).byBuild;
    expect(g!.buildModel).toBe("glm-4.6");
    expect(g!.medianCostUsd).toBeNull();
  });
});
