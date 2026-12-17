import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  CLOUD_MCP_NAME,
  RUN_MCP_NAME,
  type CustomHandoff,
  type SessionLaunchOptions,
  type StartCustomHandoffResult,
  type StartSessionInput,
  type T3LaunchWorkspace,
  type TaskLink,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { createCustomHandoffLauncher } from "./customHandoff.ts";
import type { TaskThreadInput } from "./t3.ts";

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

describe("starting a custom hand-off as a T3 Code thread", () => {
  it("launches the rendered prompt on the hand-off's model in the project's checkout, and links the thread", async () => {
    const app = appWith([handoff({ model: { tier: "deep" } })]);
    const { status, body } = await app.start("sandbox", app.task.id, { boardUrl: "http://127.0.0.1:5317" });
    expect(status).toBe(201);
    const { input } = app.launches[0]!;
    expect(input.prompt).toBe(body.prompt);
    expect(input.prompt).toContain(`#1 "Work"\nBoard: http://127.0.0.1:5317/?task=${app.task.id}\n`);
    expect(input.prompt).toContain(`Call get_task("${app.task.id}") on the ${CLOUD_MCP_NAME} MCP server to read it.`);
    expect(input.prompt).toContain("\n\nRun the sandbox.\n\nThis thread is already linked to the task");
    expect(input).toMatchObject({
      title: "#1 Sandbox check · Work",
      work: true,
      followUp: true,
      modelChoice: { tier: "deep" },
      workspace: { mode: "current" },
    });
    expect(body).toMatchObject({
      name: "Sandbox check",
      target: "t3-code",
      session: null,
      workspace: "current",
      fellBack: false,
      model: "claude-sonnet-5-5",
    });
    expect(body.link).toMatchObject({ kind: "t3_thread", taskId: app.task.id });
    // The deep tier has no T3 Code model here, so the thread started on T3's default: the toast says so.
    expect(body.note).toContain("The Deep tier has no T3 Code model");
  });

  it("leaves the model to the task and uses the board's own URL when the browser sends none", async () => {
    const app = appWith([handoff()]);
    const { body } = await app.start("sandbox");
    expect(app.launches[0]!.input).not.toHaveProperty("modelChoice");
    expect(body.prompt).toMatch(/Board: http:\/\/127\.0\.0\.1:\d+\/\?task=/);
    expect(body.note).toBeNull();
  });

  it("falls back to a new worktree when the task has no worktree of its own, and says so", async () => {
    const app = appWith([handoff({ workspace: "task_worktree" }), handoff({ id: "fresh", workspace: "new_worktree" })]);
    const fallback = await app.start("sandbox");
    expect(app.launches[0]!.input).not.toHaveProperty("workspace");
    expect(fallback.body).toMatchObject({ workspace: "new_worktree", branch: "main", fellBack: true });
    // Asked for a new worktree: nothing fell back.
    const fresh = await app.start("fresh");
    expect(fresh.body).toMatchObject({ workspace: "new_worktree", fellBack: false });
  });

  it("starts an integration epic's task from the epic's branch", async () => {
    const app = appWith([handoff({ workspace: "new_worktree" })]);
    const epic = app.services.tasks.create({ projectId: app.project.id, title: "Epic", kind: "epic" });
    app.services.tasks.setDelivery(epic.id, "integration", "epic/2-epic", "user");
    const child = app.services.tasks.create({ projectId: app.project.id, title: "Child", epicId: epic.id });
    await app.start("sandbox", child.id);
    expect(app.launches[0]!.input).toMatchObject({ baseRef: "epic/2-epic", startFromOrigin: true });
  });
});

/**
 * The launcher with a fake machine holding the task: a CLI session starts there (Cortex has no terminal), so its
 * options are the machine's and what `startSession` is asked is recorded.
 */
function onMachine(app: ReturnType<typeof appWith>, there: Partial<SessionLaunchOptions> = {}) {
  const sessions: StartSessionInput[] = [];
  const options: SessionLaunchOptions = {
    clis: [{ harness: "claude-code", available: true, path: null }],
    workspaceRoot: "/home/me/app",
    isRepo: false,
    branches: [],
    defaultBaseRef: null,
    taskBranches: [],
    models: { "claude-code": null, codex: null, "copilot-cli": null, antigravity: null },
    tier: null,
    model: null,
    machine: { name: "engine" },
    ...there,
  };
  const launcher = createCustomHandoffLauncher({
    services: () => app.services,
    boardUrl: () => "http://127.0.0.1:4317",
    launchThread: (taskId, input, actor) => app.integrations.launchT3TaskThread(taskId, input, actor),
    taskBranches: () => Promise.resolve(options.taskBranches ?? []),
    sessionOptions: () => Promise.resolve(options),
    startSession: (_taskId, input) => {
      sessions.push(input);
      const branch = input.workspace.mode === "new_worktree" ? `${BRAND.id}/1-abcd1234` : null;
      return Promise.resolve({
        launched: true,
        command: "tmux attach -t s",
        error: null,
        cwd: "/home/me/app",
        branch,
        shortPrompt: null,
        shortReason: null,
        linkId: null,
        detached: { machine: "engine", tmux: "s" },
      });
    },
  });
  return { launcher, sessions };
}

describe("starting a custom hand-off as a CLI session", () => {
  it("starts the CLI on the machine with the prompt on the hand-off's model, under the hand-off's name", async () => {
    const app = appWith([handoff({ target: "claude-code", model: { tier: "deep" } })]);
    const { launcher, sessions } = onMachine(app);
    const started = await launcher.start(app.task.id, "sandbox", {}, "test");
    expect(started).toMatchObject({
      target: "claude-code",
      link: null,
      workspace: "current",
      model: "opus",
      note: null,
    });
    expect(started.session).toMatchObject({ launched: true, detached: { machine: "engine" } });
    expect(sessions).toEqual([
      expect.objectContaining({
        harness: "claude-code",
        model: "opus",
        effort: "high",
        workspace: { mode: "current" },
        label: "Sandbox check on #1",
        prompt: expect.stringContaining("Run the sandbox."),
      }),
    ]);
  });

  it("names the board's server as the machine gives it to a session, whatever this computer's CLI calls it", async () => {
    const app = appWith([handoff({ target: "claude-code" })]);
    const { launcher, sessions } = onMachine(app);
    const started = await launcher.start(app.task.id, "sandbox", { mcpName: "my-board" }, "test");
    expect(started.prompt).toContain(`on the ${RUN_MCP_NAME} MCP server`);
    expect(started.prompt).not.toContain("my-board");
    expect(sessions.map((s) => s.prompt)).toEqual([started.prompt]);
    expect((await app.start("sandbox", app.task.id, { mcpName: "not a name" })).status).toBe(400);
  });

  it("runs in the checkout when the machine's folder isn't a repository, whatever the hand-off asked", async () => {
    const app = appWith([handoff({ target: "claude-code", workspace: "task_worktree" })]);
    const { launcher, sessions } = onMachine(app);
    const started = await launcher.start(app.task.id, "sandbox", {}, "test");
    expect(started).toMatchObject({ workspace: "current", fellBack: false, model: null });
    expect(sessions[0]!.workspace).toEqual({ mode: "current" });
  });

  it("is not found in the dialog's launch options under an unknown id", async () => {
    const app = appWith([handoff({ target: "claude-code" })]);
    expect((await app.request(`/api/tasks/${app.task.id}/session-launch-options?handoff=nope`)).status).toBe(404);
  });
});

describe("a custom hand-off in a repository", () => {
  it("makes a new worktree when the task has none and says so, then runs in the task's worktree once it has one", async () => {
    const app = appWith([handoff({ target: "claude-code", workspace: "task_worktree" })]);
    const fresh = onMachine(app, { isRepo: true, branches: ["main", "origin/main"], defaultBaseRef: "origin/main" });
    const first = await fresh.launcher.start(app.task.id, "sandbox", {}, "test");
    expect(first).toMatchObject({ workspace: "new_worktree", fellBack: true });
    expect(first.branch).toMatch(new RegExp(`^${BRAND.id}/1-[0-9a-f]{8}$`));
    expect(fresh.sessions[0]!.workspace).toEqual({ mode: "new_worktree", baseRef: "origin/main" });

    // Once the task has a worktree of its own, the next start runs there, and so does a T3 Code thread.
    const branch = first.branch!;
    const own = {
      name: branch,
      sources: [{ kind: "t3_thread" as const, label: "T3 thread", inactive: false }],
      worktreePath: "/home/me/wt",
      inactive: false,
    };
    const again = onMachine(app, { isRepo: true, branches: ["origin/main"], taskBranches: [own] });
    const second = await again.launcher.start(app.task.id, "sandbox", {}, "test");
    expect(second).toMatchObject({ workspace: "task_worktree", fellBack: false });
    expect(again.sessions[0]!.workspace).toEqual({ mode: "existing_worktree", worktreePath: "/home/me/wt", branch });

    app.services.settings.update({
      customHandoffs: [handoff({ id: "thread", target: "t3-code", workspace: "task_worktree" })],
    });
    const thread = await again.launcher.start(app.task.id, "thread", {}, "test");
    expect(app.launches[0]!.input.workspace).toMatchObject({ mode: "existing_worktree", branch });
    expect(thread).toMatchObject({ workspace: "task_worktree", fellBack: false, branch });
  });
});

describe("a custom hand-off that can't start", () => {
  const message = async (app: ReturnType<typeof appWith>, id: string, taskId?: string) => {
    const { status, body } = await app.start(id, taskId);
    return { status, message: body.error?.message };
  };

  it("is not found under an unknown id", async () => {
    const app = appWith([handoff()]);
    expect(await message(app, "nope")).toEqual({ status: 404, message: "No custom hand-off with id nope" });
    expect(app.launches).toHaveLength(0);
  });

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
