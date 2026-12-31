import { randomUUID } from "node:crypto";
import {
  type SailRun,
  type MachineT3Status,
  type ProvidersStatus,
  T3_NOT_ANSWERING,
  t3StateBlocker,
  type TaskLink,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { RunnerRequest, RunnerResult, RunPatch } from "../../sail/types.ts";
import { createTestHarness } from "../../test/harness.ts";
import { agentMcpBlocker, createMachineRunner, createT3Blocker, isOwnThread } from "./runnerWork.ts";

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
  it("keeps T3 Code (or Auto) when this machine's T3 Code can take it, from origin", async () => {
    const { sent, start } = setup();
    const { result, patches } = await start();
    expect(result).toMatchObject({ runner: "t3", threadUrl: "t3code://threads/engine-env/new" });
    expect(sent[0]).toMatchObject({ kind: "start", options: { runner: "t3" }, workspace: { fromOrigin: true } });
    // Nothing to say about it: it ran where the automation said.
    expect(patches.some((p) => p.detail?.includes("Ran headless"))).toBe(false);

    await start({ options: { runner: "auto" } });
    expect(sent[1]).toMatchObject({ options: { runner: "auto" } });
  });

  it("runs headless and says why when this machine's T3 Code can't take it", async () => {
    const { sent, start } = setup("its T3 Code isn't connected");
    const { result, patches } = await start();
    expect(sent[0]).toMatchObject({ options: { runner: "headless" }, workspace: { fromOrigin: true } });
    // On top of everything the run records as its detail, and of its result's.
    const note = "Ran headless on engine: its T3 Code isn't connected.";
    expect(patches.map((p) => p.detail)).toEqual([note, `${note}\nModel: haiku`]);
    expect(result).toMatchObject({ runner: "headless", detail: `${note}\nModel: haiku` });
  });

  it("follows a T3 Code pick on the task, and sends it headless with the note when T3 Code can't take it", async () => {
    const neon = { t3: { selection: { instanceId: "antigravity", model: "neon", options: [] }, label: "Neon" } };
    const up = setup();
    up.s.tasks.update(up.task.id, { operationModels: { taskRun: neon } }, "test");
    await up.start({ options: { runner: "headless" } });
    expect(up.sent[0]).toMatchObject({ options: { runner: "t3" }, runnerDecided: true });

    const blocked = setup("its T3 Code isn't connected");
    blocked.s.tasks.update(blocked.task.id, { operationModels: { taskRun: neon } }, "test");
    const { result } = await blocked.start();
    // Decided here, so the local runner doesn't turn it back into a T3 run on the task's pick.
    expect(blocked.sent[0]).toMatchObject({ options: { runner: "headless" }, runnerDecided: true });
    expect(result.detail).toContain("Ran headless on engine: its T3 Code isn't connected.");
  });

  it("runs a model picked for a CLI headless without asking T3 Code, for a Cortex too old to say so", async () => {
    const { sent, asked, start } = setup();
    const { result } = await start({ options: { runner: "t3", modelChoice: { provider: "codex", model: "gpt-5.5" } } });
    expect(asked).toEqual([]);
    expect(sent[0]).toMatchObject({ options: { runner: "headless" }, runnerDecided: true });
    expect(result.detail).toBe(
      "Ran headless, not in T3 Code: its model, gpt-5.5, is set to run on Codex.\nModel: haiku",
    );
  });

  it("keeps the reason Cortex sent it headless in its own detail, which a restart of Cortex reads again", async () => {
    const { start } = setup();
    const headlessNote = "Ran headless, not in T3 Code: its model, haiku, is set to run on Claude Code.";
    const { result, patches } = await start({ options: { runner: "headless" }, headlessNote });
    expect(patches.map((p) => p.detail)).toEqual([headlessNote, `${headlessNote}\nModel: haiku`]);
    expect(result.detail).toBe(`${headlessNote}\nModel: haiku`);
  });

  it("doesn't ask T3 Code about a run that is headless anyway", async () => {
    const { sent, asked, start } = setup("its T3 Code isn't connected");
    const headless = await start({ options: { runner: "headless" } });
    // A read-only run (a review) can't be a T3 thread whatever its automation's runner.
    const readOnly = await start({ access: "read-only" });
    expect(asked).toEqual([]);
    expect(sent.map((r) => r.options.runner)).toEqual(["headless", "headless"]);
    for (const { patches } of [headless, readOnly]) {
      expect(patches.some((p) => p.detail?.includes("Ran headless"))).toBe(false);
    }
  });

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

describe("t3StateBlocker", () => {
  it("says why each state of this machine's T3 Code can't take a run", () => {
    expect(t3StateBlocker({ state: "connected", detail: null })).toBeNull();
    expect(t3StateBlocker({ state: "read-only", detail: null })).toBe(
      "its T3 Code connection can only read, so it can't start threads",
    );
    expect(t3StateBlocker({ state: "not-connected", detail: null })).toBe("its T3 Code isn't connected");
    expect(t3StateBlocker({ state: "not-running", detail: null })).toBe("T3 Code isn't running there");
    expect(t3StateBlocker({ state: "not-running", detail: T3_NOT_ANSWERING })).toBe(
      "T3 Code is running there but isn't answering",
    );
    expect(t3StateBlocker({ state: "not-running", detail: "fetch failed" })).toBe(
      "T3 Code isn't answering there (fetch failed)",
    );
    expect(t3StateBlocker({ state: "error", detail: "token expired" })).toBe(
      "its T3 Code refused the connection (token expired)",
    );
  });
});

/** A blocker over a fake T3 Code whose state goes through `states` (one per look), and what it asked. */
const blockerFor = (opts: {
  states: MachineT3Status["state"][];
  project?: "found" | "none" | "unreachable";
  agentMcp?: string | null;
}) => {
  const s = createTestHarness({ role: "runner" }).services;
  const project = s.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const states = [...opts.states];
  const looked: string[] = [];
  const blocker = createT3Blocker({
    services: () => s,
    t3: {
      test: () => {
        looked.push("test");
        states.shift();
        return Promise.resolve({} as never);
      },
      projectFor: (id) => {
        looked.push(`project ${id === project.id ? "App" : id}`);
        if (opts.project === "unreachable") return Promise.reject(new Error("T3 Code is not running"));
        return Promise.resolve(
          opts.project === "none" ? null : { id: "t3-app", title: "App", workspaceRoot: "/work/app" },
        );
      },
    },
    status: () => ({ state: states[0]!, detail: null }),
    ...(opts.agentMcp !== undefined
      ? {
          agentMcp: () => {
            looked.push("mcp");
            return Promise.resolve(opts.agentMcp!);
          },
        }
      : {}),
  });
  return { blocker: () => blocker({ projectId: project.id }), looked };
};

describe("createT3Blocker", () => {
  it("lets a run be a T3 thread when T3 Code is connected and has the project", async () => {
    const { blocker, looked } = blockerFor({ states: ["connected"] });
    expect(await blocker()).toBeNull();
    // Connected already: no fresh look.
    expect(looked).toEqual(["project App"]);
  });

  it("looks again at a T3 Code that isn't connected before saying so", async () => {
    const back = blockerFor({ states: ["not-running", "connected"] });
    expect(await back.blocker()).toBeNull();
    expect(back.looked).toEqual(["test", "project App"]);

    const off = blockerFor({ states: ["not-connected", "not-connected"] });
    expect(await off.blocker()).toBe("its T3 Code isn't connected");
    expect(off.looked).toEqual(["test"]);
  });

  it("says when T3 Code has no project for the task's, and where to add it", async () => {
    expect(await blockerFor({ states: ["connected"], project: "none" }).blocker()).toBe(
      "its T3 Code has no project for App; add it under Settings › Projects",
    );
    expect(await blockerFor({ states: ["connected"], project: "unreachable" }).blocker()).toBe(
      "its T3 Code couldn't say whether it has App (T3 Code is not running)",
    );
  });
});

describe("a T3 Code thread's agent reaching this runner's MCP", () => {
  it("is asked last, once T3 Code can take the run, and its reason sends the run headless", async () => {
    const { blocker, looked } = blockerFor({ states: ["connected"], agentMcp: "none of its agents is connected" });
    expect(await blocker()).toBe("none of its agents is connected");
    expect(looked).toEqual(["project App", "mcp"]);
    expect(await blockerFor({ states: ["connected"], agentMcp: null }).blocker()).toBeNull();
    // Not asked when the project is missing anyway.
    const none = blockerFor({ states: ["connected"], project: "none", agentMcp: "no" });
    await none.blocker();
    expect(none.looked).not.toContain("mcp");
  });

  it("counts a CLI found here with an MCP server pointing at this runner", async () => {
    const status = (providers: Array<{ found: boolean; registered: boolean; scope?: string }>) => () =>
      Promise.resolve({
        mcpUrl: "http://127.0.0.1:4318/mcp",
        checkedAt: "2026-11-29T00:00:00.000Z",
        providers: providers.map(({ found, registered, scope = null }, i) => ({
          id: i === 0 ? "claude-code" : "codex",
          cli: { found, path: null, version: null, error: null },
          mcp: { registered, connected: null, scope, name: null, detail: null },
          t3: null,
          models: null,
        })),
      } as ProvidersStatus);
    expect(
      await agentMcpBlocker(
        status([
          { found: true, registered: false },
          { found: true, registered: true },
        ]),
      ),
    ).toBeNull();
    // Registered for a CLI that isn't installed here doesn't count.
    expect(await agentMcpBlocker(status([{ found: false, registered: true }]))).toMatch(
      /^none of its agents is connected to the board, .+; connect them under Settings › Providers$/,
    );
    // Nor does one for a single project, as the thread can be in any other.
    for (const scope of ["local", "project"]) {
      const single = { found: true, registered: true, scope };
      expect(await agentMcpBlocker(status([single]))).toMatch(/^none of its agents is connected/);
      expect(await agentMcpBlocker(status([single, { ...single, scope: "user" }]))).toBeNull();
    }
    expect(await agentMcpBlocker(() => Promise.reject(new Error("timed out")))).toBe(
      "its CLIs' MCP servers couldn't be checked (timed out)",
    );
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
