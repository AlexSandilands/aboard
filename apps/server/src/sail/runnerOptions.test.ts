import {
  DEFAULT_AGENT_DEFAULTS,
  EMPTY_MODEL_TIERS,
  SailAgentDefaults,
  SailField,
  type ModelChoice,
  type RunnerChoice,
  type TaskOperationModels,
} from "@repo/contracts";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import {
  agentDefaultsFor,
  effectiveRunner,
  readRunnerOptions,
  RUNNER_DEFAULTS,
  RUNNER_FIELDS,
  RUNNER_OPTION_SHAPE,
  RunnerOptions,
} from "./runnerOptions.ts";

/** Where a task run goes, with a model set on the board, the automation, its action or the task. */
const where = (set: {
  runner: RunnerChoice;
  board?: ModelChoice;
  modelChoice?: ModelChoice;
  action?: ModelChoice;
  pick?: TaskOperationModels;
  t3On?: boolean;
}) =>
  effectiveRunner(
    { operation: "taskRun", ...(set.action ? { modelChoice: set.action } : {}) },
    { runner: set.runner, modelChoice: set.modelChoice ?? "inherit" },
    { labels: [], suggestedModel: null, operationModels: set.pick ?? {} },
    {
      providers: [
        { id: "codex", enabled: true },
        { id: "t3-code", enabled: set.t3On ?? true },
      ],
      modelTiers: EMPTY_MODEL_TIERS,
      modelProfiles: [],
      operationModels: set.board ? { taskRun: set.board } : {},
    },
  );

describe("runner options", () => {
  it("describe a valid field for each option, with defaults that parse", () => {
    expect(RUNNER_FIELDS.map((f) => f.key).sort()).toEqual(Object.keys(RUNNER_OPTION_SHAPE).sort());
    for (const field of RUNNER_FIELDS) expect(SailField.safeParse(field).success).toBe(true);
    expect(RunnerOptions.parse(RUNNER_DEFAULTS)).toEqual(RUNNER_DEFAULTS);
  });

  it("read from an automation's config, with defaults for what is missing or invalid", () => {
    expect(readRunnerOptions({})).toEqual(RUNNER_DEFAULTS);
    expect(readRunnerOptions({ runner: "headless", timeoutMinutes: 15, t3Access: "root", other: 1 })).toEqual({
      ...RUNNER_DEFAULTS,
      runner: "headless",
      timeoutMinutes: 15,
    });
  });

  it('read a stored "terminal" as headless: old settings and migrated boards may hold it, and Sail opens no terminal', () => {
    expect(readRunnerOptions({ runner: "terminal" }).runner).toBe("headless");
    const board = { runner: "terminal" as const, timeoutMinutes: 15, t3Access: "auto" as const };
    expect(SailAgentDefaults.parse(board).runner).toBe("terminal");
    expect(readRunnerOptions({}, board).runner).toBe("headless");
    const pick = { taskRun: { model: { tier: "deep" as const }, runs: "terminal" as const } };
    expect(where({ runner: "t3", pick }).runner).toBe("headless");
    expect(where({ runner: "terminal" }).runner).toBe("headless");
  });

  it("fall back to the board's agent defaults, then the built-in ones", () => {
    const board = { runner: "t3" as const, timeoutMinutes: 15, t3Access: "auto" as const };
    expect(readRunnerOptions({}, board)).toEqual({ ...board, modelChoice: RUNNER_DEFAULTS.modelChoice });
    expect(readRunnerOptions({ t3Access: "full-access", timeoutMinutes: 0 }, board)).toMatchObject({
      t3Access: "full-access",
      timeoutMinutes: 15,
    });
  });
});

describe("effectiveRunner", () => {
  const codex = { provider: "codex" as const, model: "gpt-5.5" };
  const t3 = { t3: { selection: { instanceId: "codex", model: "gpt-5.5", options: [] }, label: "GPT-5.5" } };
  const headless = {
    runner: "headless",
    note: "Ran headless, not in T3 Code: its model, gpt-5.5, is set to run on Codex.",
  };

  it("sends a run whose model was picked for a CLI headless, wherever it was picked, and says why", () => {
    for (const runner of ["auto", "t3"] as const) {
      expect(where({ runner, board: codex })).toEqual(headless);
      expect(where({ runner, modelChoice: codex })).toEqual(headless);
      expect(where({ runner, action: codex })).toEqual(headless);
      // As update_task(operationModels) stores it: a model and no place.
      expect(where({ runner, pick: { taskRun: { model: codex } } })).toEqual(headless);
    }
  });

  it("keeps the runner for a tier, for no model, and for a CLI model a tier on the task beats", () => {
    for (const runner of ["auto", "t3"] as const) {
      expect(where({ runner })).toEqual({ runner, note: null });
      expect(where({ runner, board: { tier: "deep" } })).toEqual({ runner, note: null });
      expect(where({ runner, board: codex, pick: { taskRun: { model: { tier: "deep" } } } })).toEqual({
        runner,
        note: null,
      });
    }
  });

  it("keeps a T3 Code pick on the task over a CLI model in Settings", () => {
    expect(where({ runner: "headless", board: codex, pick: { taskRun: t3 } })).toEqual({ runner: "t3", note: null });
  });

  it("says nothing when the run is headless anyway, or T3 Code isn't one of the user's providers", () => {
    expect(where({ runner: "headless", board: codex }).note).toBeNull();
    expect(where({ runner: "auto", pick: { taskRun: { model: codex, runs: "headless" } } }).note).toBeNull();
    expect(where({ runner: "auto", board: codex, t3On: false })).toEqual({ runner: "headless", note: null });
    expect(where({ runner: "t3", board: codex, t3On: false })).toEqual(headless);
  });
});

describe("agentDefaultsFor", () => {
  const board = { ...DEFAULT_AGENT_DEFAULTS, runner: "t3" as const, timeoutMinutes: 45 };

  it("gives an automation the board's value for each runner option it has", () => {
    const automation = { schema: RunnerOptions, defaults: RUNNER_DEFAULTS };
    expect(agentDefaultsFor(automation, board)).toEqual(board);
  });

  it("leaves out options the automation doesn't have or doesn't accept", () => {
    // Orchestrate: headless only, no runner or T3 access.
    const orchestrate = {
      schema: z.object({
        timeoutMinutes: RUNNER_OPTION_SHAPE.timeoutMinutes,
      }),
      defaults: { timeoutMinutes: 60 },
    };
    expect(agentDefaultsFor(orchestrate, board)).toEqual({ timeoutMinutes: 45 });
    // Review PRs: auto or headless, so a board default of T3 Code leaves its own.
    const review = {
      schema: RunnerOptions.extend({ runner: z.enum(["auto", "headless"]) }),
      defaults: { ...RUNNER_DEFAULTS, runner: "headless" },
    };
    expect(agentDefaultsFor(review, board)).not.toHaveProperty("runner");
    expect(agentDefaultsFor(review, { ...board, runner: "auto" })).toMatchObject({ runner: "auto" });
  });
});
