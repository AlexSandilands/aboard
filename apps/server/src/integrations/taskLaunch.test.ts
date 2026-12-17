import {
  RUN_MCP_NAME,
  initialEffort,
  initialModel,
  initialWhere,
  toSessionWorkspace,
  type SessionLaunchOptions,
  type TaskSummary,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { launchCommandId, sessionLaunchInput, t3LaunchInput, type TaskLaunchInput } from "./taskLaunch.ts";

function aTask(patch: Partial<TaskSummary> = {}): TaskSummary {
  const { services: s } = createTestHarness();
  const project = s.projects.create({ title: "Alpha" });
  return { ...s.tasks.summary(s.tasks.create({ projectId: project.id, title: "Work" }).id), ...patch };
}

const options: SessionLaunchOptions = {
  clis: [{ harness: "claude-code", available: true, path: "/bin/claude" }],
  workspaceRoot: "/repo",
  isRepo: true,
  branches: ["main", "epic/1-x", "origin/main", "origin/epic/1-x"],
  defaultBaseRef: "main",
  models: { "claude-code": "opus", codex: null, "copilot-cli": null, antigravity: null },
  efforts: { "claude-code": "high", codex: null, "copilot-cli": null, antigravity: null },
  tier: "deep",
  model: { name: "deep", source: "tier", label: null },
  namedWindow: false,
};

const input = (patch: Partial<TaskLaunchInput>): TaskLaunchInput => ({
  via: "t3",
  mode: "work",
  epicBranch: null,
  ...patch,
});

describe("t3LaunchInput", () => {
  it("works on the suggested model, from T3's default branch, as the card's launch does", () => {
    expect(t3LaunchInput(aTask(), input({}), "go", "id")).toEqual({ prompt: "go", commandId: "id", work: true });
  });

  it("plans on T3's default model", () => {
    expect(t3LaunchInput(aTask(), input({ mode: "plan" }), "go", "id")).toEqual({
      prompt: "go",
      commandId: "id",
      work: false,
    });
  });

  it("starts an integration epic's task from origin's copy of its branch", () => {
    const task = aTask({ integrationBranch: "epic/1-x" });
    expect(t3LaunchInput(task, input({}), "go", "id")).toMatchObject({ baseRef: "epic/1-x", startFromOrigin: true });
    // A branch the agent names is usually another task's local one.
    expect(t3LaunchInput(task, input({ baseRef: "t/2" }), "go", "id")).toMatchObject({ baseRef: "t/2" });
    expect(t3LaunchInput(task, input({ baseRef: "t/2" }), "go", "id").startFromOrigin).toBeUndefined();
  });

  it("asks about a Done task from the default branch once its epic merged, as a follow-up", () => {
    const task = aTask({ integrationBranch: "epic/1-x", status: "done" });
    expect(t3LaunchInput(task, input({ mode: "followup" }), "go", "id")).toEqual({
      prompt: "go",
      commandId: "id",
      work: false,
      followUp: true,
    });
    expect(t3LaunchInput(task, input({ mode: "followup", epicBranch: "epic/1-x" }), "go", "id")).toMatchObject({
      baseRef: "epic/1-x",
      followUp: true,
    });
  });
});

describe("sessionLaunchInput", () => {
  /** What the session dialog opens on for the same task and mode (SessionLaunchDialog's syncSessionPicks). */
  const dialog = (plan: boolean, integrationBranch: string | null) => ({
    model: initialModel(options, "claude-code", plan) || null,
    effort: initialEffort(options, "claude-code", plan),
    workspace: toSessionWorkspace(initialWhere(options, integrationBranch)),
  });

  it.each([
    ["work", false],
    ["plan", true],
  ] as const)("starts %s on the dialog's defaults", (mode, plan) => {
    const task = aTask({ integrationBranch: "epic/1-x" });
    expect(sessionLaunchInput(task, options, input({ via: "session", mode }), "claude-code", "go")).toEqual({
      harness: "claude-code",
      mode,
      prompt: "go",
      ...dialog(plan, "epic/1-x"),
      mcpName: RUN_MCP_NAME,
    });
  });

  it("starts a follow-up where the code is, as the dialog does", () => {
    const task = aTask({ integrationBranch: "epic/1-x", status: "done" });
    const merged = sessionLaunchInput(task, options, input({ via: "session", mode: "followup" }), "claude-code", "go");
    expect(merged).toMatchObject({ mode: "followup", ...dialog(false, null) });
    const onEpic = sessionLaunchInput(
      task,
      options,
      input({ via: "session", mode: "followup", epicBranch: "epic/1-x" }),
      "claude-code",
      "go",
    );
    expect(onEpic.workspace).toEqual({ mode: "new_worktree", baseRef: "origin/epic/1-x" });
  });

  it("branches from a named branch, origin's copy when asked", () => {
    const task = aTask();
    const from = (patch: Partial<TaskLaunchInput>) =>
      sessionLaunchInput(task, options, input({ via: "session", ...patch }), "claude-code", "go").workspace;
    expect(from({ baseRef: "main" })).toEqual({ mode: "new_worktree", baseRef: "main" });
    expect(from({ baseRef: "main", startFromOrigin: true })).toEqual({ mode: "new_worktree", baseRef: "origin/main" });
  });

  it("refuses a branch in a folder that isn't a repository", () => {
    expect(() =>
      sessionLaunchInput(
        aTask(),
        { ...options, isRepo: false },
        input({ via: "session", baseRef: "main" }),
        "claude-code",
        "go",
      ),
    ).toThrow("isn't a git repository");
  });
});

describe("launchCommandId", () => {
  it("is the same for every attempt at the task's next thread, and new once one is linked", () => {
    expect(launchCommandId("t", 0)).toBe(launchCommandId("t", 0));
    expect(launchCommandId("t", 1)).not.toBe(launchCommandId("t", 0));
    expect(launchCommandId("t", 0)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
