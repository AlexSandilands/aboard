import type { MachineSessionOptions, StartSessionInput } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { createSessionLaunch } from "./sessionLaunch.ts";

// A CLI session starts on the machine that holds its task (or is handed it), which starts it by itself in tmux there:
// Cortex has no folder or terminal of its own. The machine's side is in fleet/runner/cloudSessions.test.ts.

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

describe("starting a session", () => {
  it("refuses a task no machine holds, and asks no machine for anything", async () => {
    const app = setup();
    await expect(app.launch.start(app.task.id, app.input, "user")).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("choose a connected machine for it under Run on"),
    });
    expect(app.prepared).toEqual([]);
  });
});
