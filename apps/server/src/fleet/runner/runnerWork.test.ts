import { randomUUID } from "node:crypto";
import { type SailRun, type TaskLink } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { RunnerRequest, RunnerResult, RunPatch } from "../../sail/types.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createMachineRunner, isOwnThread } from "./runnerWork.ts";

// The runner every run on a machine goes through (docs/features/fleet.md#work-on-the-machine): a run set to
// T3 Code starts a thread in the machine's own T3 Code when it can, else runs headless and says why; a nudge reaches
// the task's thread only when it is in this machine's T3 Code.

const runOf = (taskId: string, projectId: string): SailRun => ({
  id: randomUUID(),
  automation: "test",
  taskId,
  projectId,
  dedupeKey: "k",
  status: "running",
  summary: "work",
  dryRun: false,
  runner: null,
  sessionId: null,
  threadUrl: null,
  worktreePath: null,
  costUsd: null,
  detail: null,
  exitCode: null,
  error: null,
  deferred: null,
  needsAttention: false,
  dismissedAt: null,
  output: null,
  model: null,
  createdAt: "2026-10-17T00:00:00.000Z",
  startedAt: "2026-10-17T00:00:00.000Z",
  finishedAt: null,
  updatedAt: "2026-10-17T00:00:00.000Z",
});

/** The machine's runner, whose own services stand in for the task Cortex sends with each run. */
function setup(blocker: string | null = null) {
  const s = createTestHarness({ role: "runner" }).services;
  s.settings.update({ machineName: "engine" });
  const project = s.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const task = s.tasks.create({
    projectId: project.id,
    title: "Build it",
    plan: { phases: [{ title: "P", steps: [{ title: "S" }] }] },
  });
  const sent: RunnerRequest[] = [];
  const asked: string[] = [];
  const t3 = { blocker };
  const runner = createMachineRunner({
    services: () => s,
    local: {
      start(request, update = () => {}) {
        sent.push(request);
        if (request.kind === "nudge") return Promise.resolve({ runner: "t3", threadUrl: "nudged", result: null });
        const t3Run = request.options.runner !== "headless";
        update({ detail: "Model: haiku" });
        return Promise.resolve(
          (t3Run
            ? { runner: "t3", threadUrl: "t3code://threads/engine-env/new", result: null }
            : { runner: "headless", detail: "Model: haiku", result: "Done" }) satisfies RunnerResult,
        );
      },
    },
    t3Blocker: (t) => {
      asked.push(t.id);
      return Promise.resolve(t3.blocker);
    },
    ownThread: (link) => link.ref.environmentId === "engine-env",
  });
  const start = async (request: Partial<RunnerRequest> = {}) => {
    const patches: RunPatch[] = [];
    const result = await runner.start(
      {
        run: runOf(task.id, project.id),
        // The task comes with the run, as Cortex sends it (ADR 0042).
        carriedTask: s.tasks.summary(task.id),
        prompt: "Do it",
        operation: "taskRun",
        options: { runner: "t3" },
        ...request,
      },
      (patch) => patches.push(patch),
    );
    return { result, patches };
  };
  const thread = (environmentId: string): TaskLink => {
    const link = s.links.add(task.id, { value: `t3code://threads/${environmentId}/thread-1` }, "agent");
    s.links.setSnapshot(link.id, { title: "T", status: "working", settled: false });
    return link;
  };
  return { s, task, sent, asked, t3, start, thread };
}

describe("a run on a machine", () => {
  it("nudges the task's thread when it is in this machine's T3 Code", async () => {
    const { sent, start, thread } = setup();
    thread("engine-env");
    const { result } = await start({ kind: "nudge", workspace: { branch: "feat/x" }, expectHead: "abc" });
    expect(sent[0]).toMatchObject({ kind: "nudge" });
    expect(result).toMatchObject({ runner: "t3", threadUrl: "nudged" });
  });

  it("starts afresh from the PR's branch when the task's thread is in another T3 Code", async () => {
    const { sent, start, thread } = setup();
    // The board's own T3 Code, where the task's thread was started before it was handed over.
    thread("board-env");
    const { result, patches } = await start({ kind: "nudge", workspace: { branch: "feat/x" }, expectHead: "abc" });
    expect(sent[0]).toMatchObject({
      kind: "start",
      options: { runner: "t3" },
      workspace: { branch: "feat/x", fromOrigin: true },
      expectHead: "abc",
    });
    expect(result.threadUrl).toBe("t3code://threads/engine-env/new");
    expect(patches[0]?.detail).toBe("Started afresh on engine: the task's T3 Code thread is in another T3 Code.");
  });

  it("nudges its own thread while its T3 Code is down or lacks the project, never starting a second agent", async () => {
    // Briefly down (a restart): the nudge goes to the local runner, which waits for T3 Code as a board does.
    const down = setup("T3 Code isn't running there");
    down.thread("engine-env");
    const { result, patches } = await down.start({
      kind: "nudge",
      workspace: { branch: "feat/x" },
      expectHead: "abc",
    });
    expect(down.sent).toMatchObject([{ kind: "nudge" }]);
    expect(result).toMatchObject({ runner: "t3", threadUrl: "nudged" });
    expect(patches).toEqual([]);
    // Nothing about T3 Code's state or the project is asked: messaging a thread needs neither.
    expect(down.asked).toEqual([]);

    const unmapped = setup("its T3 Code has no project for App");
    unmapped.thread("engine-env");
    await unmapped.start({ kind: "nudge", workspace: { branch: "feat/x" }, expectHead: "abc" });
    expect(unmapped.sent).toMatchObject([{ kind: "nudge" }]);
  });

  it("refuses a nudge it can't deliver that names no branch to start afresh on", async () => {
    const { sent, start } = setup();
    await expect(start({ kind: "nudge" })).rejects.toThrow("nothing names a branch");
    expect(sent).toEqual([]);
  });
});

describe("isOwnThread", () => {
  const link = (environmentId: string, machine?: { id: string; name: string }) =>
    ({ ref: { environmentId, threadId: "thread-1", ...(machine ? { machine } : {}) } }) as Parameters<
      typeof isOwnThread
    >[0];
  const engine = { id: "engine-id", name: "engine" };

  it("knows a thread this machine started by its machine, even while its T3 Code is down", () => {
    expect(isOwnThread(link("env-engine", engine), "engine-id", "env-engine")).toBe(true);
    // Not detected: no environment to compare, but the thread names this machine.
    expect(isOwnThread(link("env-engine", engine), "engine-id", null)).toBe(true);
    expect(isOwnThread(link("env-other", { id: "other", name: "devbox" }), "engine-id", "env-other")).toBe(false);
    // Its T3 Code was set up again since: the old environment's thread can't be messaged.
    expect(isOwnThread(link("env-old", engine), "engine-id", "env-engine")).toBe(false);
  });

  it("takes a thread naming no machine as its own only in the environment its T3 Code reports", () => {
    // A board's own runner shares the board's T3 Code, whose threads name no machine.
    expect(isOwnThread(link("env-board"), "engine-id", "env-board")).toBe(true);
    expect(isOwnThread(link("env-board"), "engine-id", "env-engine")).toBe(false);
    expect(isOwnThread(link("env-board"), "engine-id", null)).toBe(false);
  });
});
