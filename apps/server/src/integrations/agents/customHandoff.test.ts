import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CustomHandoff,
  type StartCustomHandoffResult,
  type T3LaunchWorkspace,
  type TaskLink,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import type { TaskThreadInput } from "../t3/t3.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const handoff = (patch: Partial<CustomHandoff> = {}): CustomHandoff => ({
  id: "sandbox",
  name: "Sandbox check",
  prompt: "{{task}}\n\nRun the sandbox.",
  target: "t3-code",
  skipDialog: true,
  model: "inherit",
  workspace: "current",
  projectIds: null,
  ...patch,
});

/**
 * A machine's runner with T3 Code and Claude Code set up, one project in a temp folder and one task: a hand-off
 * starts on the machine with the folder, which Cortex hasn't (cortex.ts). T3 launches are recorded instead of opening
 * a socket; a CLI session goes to a fake machine (onMachine).
 */
function appWith(handoffs: CustomHandoff[]) {
  const root = mkdtempSync(join(tmpdir(), "handoff-"));
  dirs.push(root);
  const ctx = createTestHarness({ role: "runner" });
  const s = ctx.services;
  s.settings.update({
    t3Token: "tok",
    providers: [
      { id: "t3-code", enabled: true },
      { id: "claude-code", enabled: true },
    ],
    modelTiers: {
      deep: {
        description: null,
        t3: null,
        cli: { "claude-code": "opus" },
        cliEffort: { "claude-code": "high" },
      },
    },
    customHandoffs: handoffs,
  });
  const project = s.projects.create({ title: "Alpha", workspaceRoot: root });
  const task = s.tasks.create({ projectId: project.id, title: "Work" });

  const launches: Array<{ input: TaskThreadInput; actor: string }> = [];
  /** What the fake T3 runs a launch in when the launch names no workspace. */
  const newWorktree: T3LaunchWorkspace = { mode: "new_worktree", baseRef: "main", startFromOrigin: true };
  ctx.integrations.launchT3TaskThread = (id, input, actor) => {
    launches.push({ input, actor });
    const link = s.links.add(id, { t3Thread: { environmentId: "env", threadId: `th-${launches.length}` } }, actor);
    return Promise.resolve({
      link,
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: [] },
      runtimeMode: "full-access",
      workspace: input.workspace ?? { ...newWorktree, baseRef: input.baseRef ?? "main" },
      suggestionUnavailable: null,
    });
  };

  const start = async (id: string, taskId = task.id, json: Record<string, unknown> = {}) => {
    const res = await ctx.request(`/api/tasks/${taskId}/custom-handoffs/${id}`, { method: "POST", json });
    const body = (await res.json()) as StartCustomHandoffResult & { error?: { code: string; message: string } };
    return { status: res.status, body };
  };
  const sessionLinks = () =>
    s.tasks
      .summary(task.id)
      .links.filter((l): l is Extract<TaskLink, { kind: "agent_session" }> => l.kind === "agent_session");
  return { ...ctx, root, project, task, launches, start, sessionLinks };
}

describe("a custom hand-off that can't start", () => {
  const message = async (app: ReturnType<typeof appWith>, id: string, taskId?: string) => {
    const { status, body } = await app.start(id, taskId);
    return { status, message: body.error?.message };
  };

  it("refuses a target hidden from the menus", async () => {
    const app = appWith([handoff()]);
    app.services.settings.update({ handoffMenus: { "t3-code": false } });
    expect((await message(app, "sandbox")).message).toContain("T3 Code is hidden from the hand-off menus");
    expect(app.launches).toHaveLength(0);
  });

  it("refuses a project it isn't shown on, an epic and a manual task", async () => {
    const app = appWith([handoff({ projectIds: ["another-project"] }), handoff({ id: "all" })]);
    expect((await message(app, "sandbox")).message).toContain("isn't shown on this task's project");
    const epic = app.services.tasks.create({ projectId: app.project.id, title: "Epic", kind: "epic" });
    expect((await message(app, "all", epic.id)).message).toContain("is an epic");
    const manual = app.services.tasks.create({ projectId: app.project.id, title: "Call", manual: true });
    expect((await message(app, "all", manual.id)).message).toContain("is a manual task");
    expect(app.launches).toHaveLength(0);
  });
});
