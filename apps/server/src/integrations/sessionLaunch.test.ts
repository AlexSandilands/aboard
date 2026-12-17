import type { MachineSessionOptions, StartSessionInput } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { createSessionLaunch } from "./sessionLaunch.ts";

// A CLI session starts on the machine that holds its task (or is handed it), which starts it by itself in tmux there:
// Cortex has no folder or terminal of its own. The machine's side is in fleet/cloudSessions.test.ts.

const ENGINE = { id: "machine-1", name: "engine" };

const THERE: MachineSessionOptions = {
  workspaceRoot: "/home/me/app",
  isRepo: true,
  branches: ["main", "origin/main"],
  defaultBaseRef: "origin/main",
  clis: [{ harness: "claude-code", available: true, path: "/usr/bin/claude" }],
};

/** The session launcher over a board's services, with a fake machine that holds the task when `held`. */
function setup(opts: { held?: boolean; target?: boolean } = {}) {
  const ctx = createTestHarness();
  const s = ctx.services;
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Work" }));
  const prepared: unknown[] = [];
  const launch = createSessionLaunch({
    services: () => s,
    remote: () => ({
      holder: () => (opts.held ? ENGINE : null),
      sessionOptions: () => Promise.resolve(THERE),
      prepareSession: (_taskId, request) => {
        prepared.push(request);
        return Promise.resolve({ cwd: "/home/me/app", branch: null, linkId: null, machine: ENGINE });
      },
    }),
    launchTarget: () => (opts.target ? ENGINE : null),
    moves: () => false,
  });
  const input: StartSessionInput = {
    harness: "claude-code",
    mode: "work",
    prompt: "Go",
    model: null,
    workspace: { mode: "current" },
  };
  return { ...ctx, task, launch, input, prepared };
}

describe("a session's launch options", () => {
  it("are the machine's folder, branches and CLIs, with the tier's CLI model", async () => {
    const app = setup({ held: true });
    asOwner(() =>
      app.services.settings.update({
        modelTiers: {
          deep: {
            description: null,
            t3: null,
            cli: { "claude-code": "opus", "copilot-cli": " " },
            cliEffort: { "claude-code": "high" },
          },
        },
      }),
    );
    app.services.tasks.update(app.task.id, { suggestedModel: { tier: "deep" } }, "u");
    expect(await app.launch.options(app.task.id)).toMatchObject({
      ...THERE,
      taskBranches: [],
      models: { "claude-code": "opus", "copilot-cli": null },
      efforts: { "claude-code": "high", "copilot-cli": null },
      tier: "deep",
      model: { name: "Deep", source: "tier", label: null },
      machine: { name: "engine" },
    });
  });

  it("offer the model a task label picks over its tier, and say which label", async () => {
    // A task to be handed to the machine as it starts has that machine's options too.
    const app = setup({ target: true });
    asOwner(() =>
      app.services.settings.update({
        modelTiers: { deep: { description: null, t3: null, cli: { "claude-code": "opus" } } },
        modelProfiles: [
          { id: "fast", name: "Fast", labels: ["quick"], description: null, t3: null, cli: { "copilot-cli": "gpt-5" } },
        ],
      }),
    );
    app.services.tasks.update(app.task.id, { suggestedModel: { tier: "deep" }, labels: ["quick"] }, "u");
    expect(await app.launch.options(app.task.id)).toMatchObject({
      models: { "claude-code": null, "copilot-cli": "gpt-5" },
      tier: "deep",
      model: { name: "Fast", source: "label", label: "quick" },
      machine: { name: "engine" },
    });
  });

  it("follow a custom hand-off's model over the task's own", async () => {
    const app = setup({ held: true });
    asOwner(() =>
      app.services.settings.update({
        modelTiers: {
          deep: { description: null, t3: null, cli: { "claude-code": "opus" }, cliEffort: { "claude-code": "high" } },
        },
      }),
    );
    expect((await app.launch.options(app.task.id)).models["claude-code"]).toBeNull();
    const preset = await app.launch.options(app.task.id, { tier: "deep" });
    expect(preset.models["claude-code"]).toBe("opus");
    expect(preset.efforts?.["claude-code"]).toBe("high");
  });

  it("are refused for a task no machine holds or is to be handed", async () => {
    const app = setup();
    await expect(app.launch.options(app.task.id)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("No machine holds #1, so there is nowhere to start a session"),
    });
  });
});

describe("starting a session", () => {
  it("has the machine holding the task start it in tmux", async () => {
    const app = setup({ held: true });
    const result = await app.launch.start(app.task.id, app.input, "user");
    expect(result).toMatchObject({ launched: true, detached: { machine: "engine" }, cwd: "/home/me/app" });
    expect(result.command).toMatch(/^tmux attach -t /);
    expect(app.prepared).toHaveLength(1);
  });

  it("refuses a task no machine holds, and asks no machine for anything", async () => {
    const app = setup();
    await expect(app.launch.start(app.task.id, app.input, "user")).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("choose a connected machine for it under Run on"),
    });
    expect(app.prepared).toEqual([]);
  });
});

describe("the task's own branches", () => {
  it("are the branches its links name, with no worktree: Cortex has no checkout", async () => {
    const app = setup();
    const link = app.services.links.add(app.task.id, { value: "https://github.com/acme/app/pull/7" }, "agent");
    app.services.links.setSnapshot(link.id, {
      state: "open",
      title: "Fix",
      checks: "none",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "feat/fix",
      updatedAt: null,
    });
    expect(await app.launch.taskBranches(app.task.id)).toEqual([
      expect.objectContaining({ name: "feat/fix", worktreePath: null }),
    ]);
  });
});

describe("CLI models in Settings", () => {
  it("saves a tier's and a custom model's CLI efforts, dropping one whose model isn't set", () => {
    const app = setup();
    const saved = asOwner(() =>
      app.services.settings.update({
        modelTiers: {
          deep: {
            description: null,
            t3: null,
            cli: { "claude-code": "opus", "copilot-cli": " " },
            cliEffort: { "claude-code": "high", "copilot-cli": "low" },
          },
        },
        modelProfiles: [
          { id: "fast", name: "Fast", labels: [], description: null, t3: null, cliEffort: { "claude-code": "low" } },
          {
            id: "slow",
            name: "Slow",
            labels: [],
            description: null,
            t3: null,
            cli: { "claude-code": "opus" },
            cliEffort: { "claude-code": "max" },
          },
        ],
      }),
    );
    expect(saved.modelTiers.deep.cliEffort).toEqual({ "claude-code": "high" });
    expect(saved.modelProfiles.map((p) => p.cliEffort)).toEqual([undefined, { "claude-code": "max" }]);
  });

  it("won't save an effort the harness's CLI doesn't take", () => {
    const app = setup();
    expect(() =>
      asOwner(() =>
        app.services.settings.update({
          modelTiers: {
            light: {
              description: null,
              t3: null,
              cli: { "claude-code": "haiku" },
              cliEffort: { "claude-code": "none" },
            },
          },
        }),
      ),
    ).toThrow(/Claude Code has no effort none/);
  });

  it("won't save a tier's CLI model that isn't a model name", () => {
    const app = setup();
    expect(() =>
      asOwner(() =>
        app.services.settings.update({
          modelTiers: { light: { description: null, t3: null, cli: { "claude-code": "haiku && calc" } } },
        }),
      ),
    ).toThrow(/Not a model name/);
  });
});
