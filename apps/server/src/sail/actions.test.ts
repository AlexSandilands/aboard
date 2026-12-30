import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve as resolvePath } from "node:path";
import {
  BRAND,
  EMPTY_MODEL_TIERS,
  type AgentHarness,
  type SailRun,
  type ModelProfile,
  type OperationSettings,
  type ProviderSetting,
  type T3IntegrationStatus,
  type TaskOperationModels,
  isPassingError,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEnvironment } from "../integrations/childEnv.ts";
import type { AgentJob } from "../integrations/agents/headlessAgent.ts";
import { createHeadlessExecutor, type HeadlessExecutor } from "../integrations/agents/headlessExecutor.ts";
import {
  t3Unavailable,
  type T3Integration,
  type TaskThreadInput,
  type ThreadWorkspace,
} from "../integrations/t3/t3.ts";
import { RUN_SERVER_NAME } from "../mcp/runTokens.ts";
import { FAKE_SESSION_ID, startRunToolsServer, writeFakeAcpAgent } from "../test/fakeAcpAgent.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { createTestHarness } from "../test/harness.ts";
import { PROCESS_TEST_TIMEOUT, PROCESS_WAIT, SERVER_WAIT } from "../test/timeouts.ts";

/** Built at runtime, so it reads as no credential to anything scanning the source. */
const BOARD_TOKEN = ["board", "test", "value"].join("-");
const RUN_TOKEN = ["run", "test", "value"].join("-");
import { GUARD_HOOK_NAME, GUARD_REPLACED_NOTE, type ProbeHooks } from "./pushGuard.ts";
import { createMachineRunner } from "../fleet/runner/runnerWork.ts";
import { createSailRunner, headlessRun, runCommandId } from "./actions.ts";
import { folderKey } from "./worktrees.ts";
import { RUNNER_DEFAULTS, readRunnerOptions } from "./runnerOptions.ts";
import { MachineWaitError, RunAbandonedError, WorktreeHeadError, type RunnerRequest, type RunPatch } from "./types.ts";
import { jobError } from "../fleet/shared/work.ts";

const SESSION = "11111111-2222-4333-8444-555555555555";
const ALL_PROVIDERS: ProviderSetting[] = [
  { id: "claude-code", enabled: true },
  { id: "codex", enabled: true },
];
const plan = { phases: [{ title: "Build", steps: [{ title: "a" }] }] };

const T3_UP: T3IntegrationStatus = {
  detected: true,
  origin: "http://127.0.0.1:3773",
  environmentId: "env-1",
  label: "T3",
  liveStatus: "ok",
  error: null,
};
/** What a T3 run on a task with no tier records: T3's default model, from the light fallback. */
const T3_DEFAULT_RUN = { provider: "t3-code", model: null, effort: null, source: "fallback" };
const T3_DOWN: T3IntegrationStatus = { ...T3_UP, detected: false, origin: null, liveStatus: "off" };

/** A thread whose workspace is ready and whose agent is running. */
const WORKSPACE: ThreadWorkspace = {
  worktreePath: "/t3/worktrees/app/t3-1",
  branch: "t3/1",
  runStatus: "running",
  latestRunId: "run-1",
  lastError: null,
  updatedAt: "2026-10-17T08:00:00.000Z",
};
const FETCH_FAILED = "Workspace preparation failed during provision worktree: git fetch origin failed";

/** The agent's git is pointed at the push guard: the folder guard, or the config hook where git runs those. */
const GUARDED = new RegExp(
  `^('core\\.hooksPath=.*sail-hooks'|'core\\.hooksPath=.*sail-hooks' 'hook\\.${GUARD_HOOK_NAME}\\.event=pre-push' 'hook\\.${GUARD_HOOK_NAME}\\.command=.*-guard/pre-push.*' 'hook\\.${GUARD_HOOK_NAME}\\.enabled=true' 'hook\\.pre-push\\.enabled=true')$`,
);

const result = (fields: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", ...fields });

// Real git processes are slow on a loaded Windows machine.
describe("Sail runner", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  // The first fixture in a file builds the template repositories, a dozen git processes.
  beforeEach(() => {
    repo = createGitFixture();
  }, PROCESS_TEST_TIMEOUT);
  afterEach(() => repo.cleanup());

  function setup(
    opts: {
      t3?: T3IntegrationStatus;
      /** What T3 reports after a fresh look (the runner asks when its cached status isn't ready). */
      t3AfterLook?: T3IntegrationStatus;
      /** Fails the first launches, in order. */
      launchFailures?: Error[];
      /** Fails the first posts into a thread, in order. */
      nudgeFailures?: Error[];
      holdMs?: number;
      /** What T3 says about the thread on each look while its workspace is prepared; the last one repeats. */
      workspaces?: Array<Partial<ThreadWorkspace> | null>;
      /** Fails the request to prepare a workspace again. */
      retryFailure?: Error;
      /** One failure per retry of T3's preparation, before `retryFailure`. */
      retryFailures?: Error[];
      prepareMs?: number;
      agent?: (job: AgentJob) => Promise<string>;
      /** The plain folders in use, shared with another runner's, as a runner's boards share one. */
      plainFolders?: Set<string>;
      /** What the push guard's probe hears from git; the machine's own git when unset. */
      probeHooks?: ProbeHooks;
      /** The MCP servers each provider lists; none passed when unset. */
      userMcpServers?: (provider: AgentHarness, cwd: string) => Promise<string[] | null>;
      /** Runs headless jobs instead of `agent` (a conversation driver's, on a fake agent). */
      executor?: HeadlessExecutor;
      /** Collects what the runner warns about. */
      warnings?: string[];
    } = {},
  ) {
    const h = createTestHarness({ role: "runner" });
    // Every CLI added, Claude Code first: a run goes to the first that can do what it needs (resolveOperationModel).
    h.services.settings.update({ providers: ALL_PROVIDERS });
    const project = h.services.projects.create({ title: "App", workspaceRoot: repo.checkout });
    const task = h.services.tasks.create({ projectId: project.id, title: "Add exports", plan });
    const jobs: AgentJob[] = [];
    const launches: TaskThreadInput[] = [];
    const sent: Array<{ text: string; commandId: string }> = [];
    const linked: string[] = [];
    const looks: number[] = [];
    const failures = [...(opts.launchFailures ?? [])];
    const nudgeFailures = [...(opts.nudgeFailures ?? [])];
    const workspaces = [...(opts.workspaces ?? [{}])];
    const retries: Array<{ runId: string; commandId: string }> = [];
    const retryFailures = [...(opts.retryFailures ?? [])];
    const t3: Pick<
      T3Integration,
      "status" | "test" | "launchTaskThread" | "sendToThread" | "threadWorkspace" | "retryPreparation"
    > = {
      status: () => opts.t3 ?? T3_DOWN,
      test: async () => {
        looks.push(1);
        return opts.t3AfterLook ?? opts.t3 ?? T3_DOWN;
      },
      launchTaskThread: async (taskId, input) => {
        launches.push(input);
        const failure = failures.shift();
        if (failure) throw failure;
        // As T3's own: after the launch's options and branches, the last word before the launch call.
        await input.beforeLaunch?.();
        const link = h.services.links.add(taskId, { t3Thread: { environmentId: "env-1", threadId: "thread-9" } }, "x");
        return {
          link,
          modelSelection: { instanceId: "claude", model: "m", options: [] },
          runtimeMode: "full-access",
          workspace: { mode: "current" },
          suggestionUnavailable: null,
        };
      },
      sendToThread: async (_link, text, commandId, options) => {
        // As T3's own: the last word once its connection is open, right before the message goes.
        await options?.beforeSend?.();
        sent.push({ text, commandId });
        const failure = nudgeFailures.shift();
        if (failure) throw failure;
      },
      threadWorkspace: async () => {
        const next = workspaces.length > 1 ? workspaces.shift()! : workspaces[0]!;
        return next === null ? null : { ...WORKSPACE, ...next };
      },
      retryPreparation: async (_link, runId, commandId, options) => {
        await options?.beforeSend?.();
        retries.push({ runId, commandId });
        const failure = retryFailures.shift() ?? opts.retryFailure;
        if (failure) throw failure;
      },
    };
    const runner = createSailRunner({
      services: () => h.services,
      ...(opts.plainFolders ? { plainFolders: opts.plainFolders } : {}),
      t3,
      t3HoldMs: opts.holdMs ?? 0,
      t3RetryMs: 5,
      t3PrepareMs: opts.prepareMs ?? 10_000,
      t3PreparePollMs: 2,
      worktreesDir: repo.worktrees,
      newSessionId: () => SESSION,
      sessionLinked: (id) => linked.push(id),
      boardMcp: () => ({ url: "http://127.0.0.1:4317/mcp", token: BOARD_TOKEN }),
      runTools: { mint: () => ({ url: "http://127.0.0.1:4317/mcp/run", token: RUN_TOKEN, revoke: () => {} }) },
      runAgent: async (job) => {
        jobs.push(job);
        return opts.agent ? opts.agent(job) : result({ result: "Done", session_id: SESSION, total_cost_usd: 0.75 });
      },
      ...(opts.probeHooks ? { probeHooks: opts.probeHooks } : {}),
      ...(opts.userMcpServers ? { userMcpServers: opts.userMcpServers } : {}),
      ...(opts.executor ? { executor: opts.executor } : {}),
      log: { warn: (line: string) => void opts.warnings?.push(line) },
    });
    // Each setup makes its own run, so worktrees from two setups in one test don't collide.
    const run: SailRun = {
      id: randomUUID(),
      automation: "test",
      taskId: task.id,
      projectId: project.id,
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
    };
    const patches: RunPatch[] = [];
    const start = (request: Partial<RunnerRequest> & { options?: Record<string, unknown> } = {}) =>
      runner.start({ run, prompt: "Do the task", operation: "taskRun", options: {}, ...request }, (p) =>
        patches.push(p),
      );
    return {
      h,
      project,
      task,
      run,
      runner,
      jobs,
      launches,
      sent,
      linked,
      t3,
      start,
      patches,
      looks,
      retries,
      worktrees: repo.worktrees,
    };
  }

  it("runs headless in a new worktree, records the session and cost, and links the session", async () => {
    const { h, task, run, jobs, linked, start, patches } = setup();
    const out = await start({
      label: "Fix PRs · PR #7",
      options: {
        runner: "auto",
        timeoutMinutes: 5,
        modelChoice: { provider: "claude-code", model: "haiku" },
      },
    });

    const name = `${task.number}-${run.id.slice(0, 8)}`;
    const path = join(repo.worktrees, "app", name);
    expect(out).toEqual({
      runner: "headless",
      sessionId: SESSION,
      worktreePath: path,
      costUsd: 0.75,
      result: "Done",
    });
    // The session and worktree are on the run before the agent starts; the cost once it ends.
    // The run records what it ran on, and says so.
    expect(patches).toEqual([
      {
        runner: "headless",
        worktreePath: path,
        sessionId: SESSION,
        model: { provider: "claude-code", model: "haiku", effort: null, source: "automation" },
      },
      { detail: "Model: haiku on Claude Code" },
      { costUsd: 0.75 },
    ]);
    const job = jobs[0]!;
    expect(job.cwd).toBe(path);
    expect(job.timeoutMs).toBe(5 * 60_000);
    // Only its time limit stops it.
    expect(job.args).not.toContain("--max-budget-usd");
    expect(job.args[job.args.indexOf("--session-id") + 1]).toBe(SESSION);
    expect(job.args[job.args.indexOf("--model") + 1]).toBe("haiku");
    expect(job.args[job.args.indexOf("--name") + 1]).toBe("#1 Add exports · Sail: Fix PRs · PR #7");
    expect(job.args[job.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(job.prompt).toContain("Do the task");
    expect(job.prompt).toContain("Sail tracks this session on the task itself, so don't link it yourself");
    expect(job.prompt).toContain(`git push -u origin sail/${name}`);
    expect(job.prompt).toContain("never push to `main`");
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`sail/${name}`);

    const links = h.services.tasks.summary(task.id).links.filter((l) => l.kind === "agent_session");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      label: "#1 Add exports · Sail: Fix PRs · PR #7",
      ref: { harness: "claude-code", sessionId: SESSION },
    });
    // So the board reads its state at once, not at the next poll.
    expect(linked).toEqual([SESSION]);
  });

  it("works on an existing branch and pushes back to it", async () => {
    const { jobs, start } = setup();
    await start({ options: { runner: "headless" }, workspace: { branch: "feature" } });
    const job = jobs[0]!;
    expect(readFileSync(join(job.cwd, "feature.txt"), "utf8")).toBe("feature\n");
    expect(job.prompt).toContain("git push origin HEAD:feature");
    await expect(setup().start({ options: { runner: "headless" }, workspace: { branch: "main" } })).rejects.toThrow(
      "default branch",
    );
  });

  it("asks before a headless agent starts, and starts none it refuses, leaving no worktree or branch of its own", async () => {
    const { jobs, start } = setup();
    const branches = () => git(repo.checkout, "branch", "--list", "sail/*");
    const before = { worktrees: git(repo.checkout, "worktree", "list"), branches: branches() };
    const refused = new RunAbandonedError("its T3 Code thread may still be at work");
    await expect(
      start({
        options: { runner: "headless" },
        beforeLaunch: () => Promise.reject(refused),
      }),
    ).rejects.toBe(refused);
    expect(jobs).toEqual([]);
    // The run recorded no worktree, so cleanup would never find the one it made.
    expect(git(repo.checkout, "worktree", "list")).toBe(before.worktrees);
    expect(branches()).toBe(before.branches);
  });

  it("asks again right before the agent's process, after the provider's setup, and links its session only then", async () => {
    const { h, task, jobs, start, linked } = setup();
    const branches = () => git(repo.checkout, "branch", "--list", "sail/*");
    const before = {
      worktrees: git(repo.checkout, "worktree", "list"),
      branches: branches(),
    };
    const sessions = () => h.services.tasks.summary(task.id).links.filter((l) => l.kind === "agent_session");
    // Fine once the worktree is made; an older agent of the task's is at work again by the time the process would start.
    const refused = new RunAbandonedError("its T3 Code thread may still be at work");
    const asked: number[] = [];
    const beforeLaunch = async () => {
      asked.push(sessions().length);
      if (asked.length > 1) throw refused;
    };
    await expect(start({ options: { runner: "headless" }, beforeLaunch })).rejects.toBe(refused);
    // Its own session wasn't linked yet when it was asked, so it couldn't be taken for another agent's.
    expect(asked).toEqual([0, 0]);
    expect(jobs).toEqual([]);
    expect(linked).toEqual([]);
    expect(sessions()).toEqual([]);
    expect(git(repo.checkout, "worktree", "list")).toBe(before.worktrees);
    expect(branches()).toBe(before.branches);
  });

  it("links a headless run's session as its process is let start", async () => {
    const { h, task, jobs, start, linked } = setup();
    const sessions = () => h.services.tasks.summary(task.id).links.filter((l) => l.kind === "agent_session");
    const asked: number[] = [];
    await start({
      options: { runner: "headless" },
      beforeLaunch: async () => void asked.push(sessions().length),
    });
    expect(asked).toEqual([0, 0]);
    expect(jobs).toHaveLength(1);
    expect(linked).toEqual([SESSION]);
  });

  it("asks the lease before Start planned's last word and checks it holds after, both before the worktree's agent and at its process", async () => {
    const { jobs, start } = setup();
    const asked: string[] = [];
    await start({
      options: { runner: "headless" },
      stillAllowed: async () => void asked.push("lease"),
      beforeLaunch: async () => void asked.push("rule"),
      stillHolds: () => void asked.push("holds"),
    });
    // Before the worktree, then after it (lease, rule, holds), then right before the process (the same again).
    expect(asked).toEqual(["lease", "lease", "rule", "holds", "lease", "rule", "holds"]);
    expect(jobs).toHaveLength(1);
  });

  it("starts nothing when the lease stopped holding while Start planned's last word was asked", async () => {
    const { jobs, start } = setup();
    const branches = () => git(repo.checkout, "branch", "--list", "sail/*");
    const before = { worktrees: git(repo.checkout, "worktree", "list"), branches: branches() };
    let rules = 0;
    let holds = true;
    const lost = new RunAbandonedError("its leave from the board to start ran out");
    await expect(
      start({
        options: { runner: "headless" },
        stillAllowed: async () => {},
        // The rule's answer is slow at the process: the grant runs out meanwhile.
        beforeLaunch: async () => {
          if (++rules > 1) holds = false;
        },
        stillHolds: () => {
          if (!holds) throw lost;
        },
      }),
    ).rejects.toBe(lost);
    expect(jobs).toEqual([]);
    expect(git(repo.checkout, "worktree", "list")).toBe(before.worktrees);
    expect(branches()).toBe(before.branches);
  });

  it("tells a last word that couldn't be asked as the lease's refusal once the lease is gone, and removes the worktree", async () => {
    const { jobs, start } = setup();
    const branches = () => git(repo.checkout, "branch", "--list", "sail/*");
    const before = { worktrees: git(repo.checkout, "worktree", "list"), branches: branches() };
    let rules = 0;
    let connected = true;
    const lost = new RunAbandonedError("engine isn't connected to the board");
    await expect(
      start({
        options: { runner: "headless" },
        stillAllowed: async () => {},
        // The link drops as the machine asks Cortex at the process.
        beforeLaunch: async () => {
          if (++rules > 1) {
            connected = false;
            throw new Error("https://cortex.test can't be reached right now");
          }
        },
        stillHolds: () => {
          if (!connected) throw lost;
        },
      }),
    ).rejects.toBe(lost);
    expect(jobs).toEqual([]);
    expect(git(repo.checkout, "worktree", "list")).toBe(before.worktrees);
    expect(branches()).toBe(before.branches);
  });

  it("removes the worktree when the last word at the process fails for another reason, before anything ran", async () => {
    const { jobs, start } = setup();
    const branches = () => git(repo.checkout, "branch", "--list", "sail/*");
    const before = { worktrees: git(repo.checkout, "worktree", "list"), branches: branches() };
    let rules = 0;
    await expect(
      start({
        options: { runner: "headless" },
        beforeLaunch: async () => {
          if (++rules > 1) throw new Error("https://cortex.test can't be reached right now");
        },
      }),
    ).rejects.toThrow("can't be reached");
    expect(jobs).toEqual([]);
    expect(git(repo.checkout, "worktree", "list")).toBe(before.worktrees);
    expect(branches()).toBe(before.branches);
  });

  it("lets one run at a time work in a plain folder, across the runners of every board on the machine", async () => {
    const folder = join(repo.worktrees, "..", `plain-${randomUUID().slice(0, 8)}`);
    mkdirSync(folder, { recursive: true });
    let finish!: () => void;
    const first = new Promise<void>((resolve) => (finish = resolve));
    const plainFolders = new Set<string>();
    const one = setup({
      plainFolders,
      agent: async () => {
        await first;
        return result({ result: "Done", session_id: SESSION });
      },
    });
    const two = setup({ plainFolders });
    // The other board names it by a link to it: the same folder.
    const link = `${folder}-link`;
    symlinkSync(folder, link, "junction");
    one.h.services.projects.update(one.project.id, { workspaceRoot: folder });
    two.h.services.projects.update(two.project.id, { workspaceRoot: link });
    const running = one.start({ options: { runner: "headless" } });
    try {
      await vi.waitFor(() => expect(one.jobs).toHaveLength(1), SERVER_WAIT);
      await expect(two.start({ options: { runner: "headless" } })).rejects.toThrow(MachineWaitError);
      expect(two.jobs.map((job) => job.cwd)).toEqual([]);
    } finally {
      finish();
      await running;
      rmSync(link, { force: true });
      rmSync(folder, { recursive: true, force: true });
    }
  });

  // Windows takes `..` off a path before the file system sees it, so only elsewhere does a link come first.
  it.skipIf(process.platform === "win32")(
    "keys a plain folder's one run, and runs it, where a link and the `..` after it lead",
    async () => {
      const folder = realpathSync(join(repo.worktrees, ".."));
      const plain = join(folder, `plain-${randomUUID().slice(0, 8)}`);
      mkdirSync(join(plain, "child"), { recursive: true });
      const alias = `${plain}-alias`;
      symlinkSync(join(plain, "child"), alias);
      let finish!: () => void;
      const first = new Promise<void>((resolve) => (finish = resolve));
      const plainFolders = new Set<string>();
      const one = setup({
        plainFolders,
        agent: async () => {
          await first;
          return result({ result: "Done", session_id: SESSION });
        },
      });
      const two = setup({ plainFolders });
      one.h.services.projects.update(one.project.id, { workspaceRoot: plain });
      // `alias/..` is the same folder, though its spelling reads as the folder that holds it.
      two.h.services.projects.update(two.project.id, { workspaceRoot: `${alias}/..` });
      const running = one.start({ options: { runner: "headless" } });
      try {
        await vi.waitFor(() => expect(one.jobs).toHaveLength(1));
        await expect(two.start({ options: { runner: "headless" } })).rejects.toThrow(MachineWaitError);
        expect(two.jobs).toEqual([]);
      } finally {
        finish();
        await running;
      }
      // And once it is free, the run works where that board's spelling leads: the same folder.
      await two.start({ options: { runner: "headless" } });
      expect(two.jobs.map((job) => job.cwd)).toEqual([plain]);
      rmSync(alias, { force: true });
      rmSync(plain, { recursive: true, force: true });
    },
  );

  it("runs in a project folder that isn't a git repository itself, recording no worktree; T3 only can't", async () => {
    const folder = join(repo.worktrees, "..", `plain-${randomUUID().slice(0, 8)}`);
    mkdirSync(folder, { recursive: true });
    try {
      const { h, project, task, jobs, start, patches } = setup({ t3: T3_UP });
      h.services.projects.update(project.id, { workspaceRoot: folder });
      // Auto would start a T3 thread, which needs a worktree: it runs headless instead.
      const out = await start({ options: { runner: "auto" } });
      expect(out).toEqual({ runner: "headless", sessionId: SESSION, costUsd: 0.75, result: "Done" });
      expect(patches[0]).not.toHaveProperty("worktreePath");
      const job = jobs[0]!;
      // Where it leads (on Windows, the long name of an 8.3 temp folder), shown as the board spells it.
      expect(folderKey(job.cwd)).toBe(folderKey(folder));
      expect(job.prompt).toContain(`in the project's folder (${folder}), which isn't a git repository`);
      expect(job.prompt).not.toContain("git push");
      const session = h.services.tasks.summary(task.id).links.find((l) => l.kind === "agent_session");
      expect(session).toMatchObject({ ref: { sessionId: SESSION } });
      expect(session?.kind === "agent_session" && folderKey(session.ref.cwd)).toBe(folderKey(folder));

      await expect(start({ options: { runner: "t3" } })).rejects.toThrow("isn't a git repository");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  describe("a project folder named through a link", () => {
    /** A folder beside the fixture's checkout, removed after the test. */
    const beside = (name: string) => {
      const path = join(realpathSync(join(repo.worktrees, "..")), `${name}-${randomUUID().slice(0, 8)}`);
      cleanups.push(() => rmSync(path, { recursive: true, force: true }));
      return path;
    };
    /** A link at `path` to `target`: a junction on Windows, which needs no rights there. */
    const link = (target: string, path: string) => {
      symlinkSync(target, path, "junction");
      cleanups.push(() => rmSync(path, { force: true }));
    };
    const cleanups: Array<() => void> = [];
    afterEach(() => {
      for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
    });

    it("is a repository where the link leads into one: the run gets a worktree, never the checkout itself", async () => {
      const inside = join(repo.checkout, `inside-${randomUUID().slice(0, 8)}`);
      mkdirSync(inside);
      cleanups.push(() => rmSync(inside, { recursive: true, force: true }));
      const alias = beside("alias");
      link(inside, alias);
      const { h, project, jobs, start, patches } = setup();
      h.services.projects.update(project.id, { workspaceRoot: alias });
      const out = await start({ options: { runner: "headless" } });
      expect(out.worktreePath).toBeTruthy();
      expect(patches[0]).toHaveProperty("worktreePath", out.worktreePath);
      expect(folderKey(jobs[0]!.cwd)).toBe(folderKey(out.worktreePath!));
    });

    // Windows takes `..` off a path before the file system sees it, so only elsewhere does a link come first.
    it.skipIf(process.platform === "win32")(
      "is the repository `alias/..` leads to, where `alias` is inside it",
      async () => {
        const inside = join(repo.checkout, `inside-${randomUUID().slice(0, 8)}`);
        mkdirSync(inside);
        cleanups.push(() => rmSync(inside, { recursive: true, force: true }));
        const alias = beside("alias");
        link(inside, alias);
        const { h, project, jobs, start, patches } = setup();
        h.services.projects.update(project.id, { workspaceRoot: `${alias}/..` });
        const out = await start({ options: { runner: "headless" } });
        expect(out.worktreePath).toBeTruthy();
        expect(patches[0]).toHaveProperty("worktreePath", out.worktreePath);
        expect(jobs[0]!.cwd).toBe(out.worktreePath);
      },
    );

    it.skipIf(process.platform === "win32")(
      "is a plain folder where `out/..` leads out of a repository to one, and runs there",
      async () => {
        const plain = beside("plain");
        mkdirSync(join(plain, "child"), { recursive: true });
        const out = join(repo.checkout, `out-${randomUUID().slice(0, 8)}`);
        link(join(plain, "child"), out);
        const { h, project, jobs, start, patches } = setup();
        h.services.projects.update(project.id, { workspaceRoot: `${out}/..` });
        const done = await start({ options: { runner: "headless" } });
        expect(done.worktreePath).toBeUndefined();
        expect(patches[0]).not.toHaveProperty("worktreePath");
        expect(jobs[0]!.cwd).toBe(plain);
      },
    );

    it("works in the folder it locked when the link is pointed elsewhere while it waits", async () => {
      const notes = beside("notes");
      mkdirSync(notes);
      const alias = beside("alias");
      link(notes, alias);
      const { h, project, jobs, start, patches } = setup();
      h.services.projects.update(project.id, { workspaceRoot: alias });
      // Pointed at the user's checkout during the last ask before the launch.
      const beforeLaunch = async () => {
        rmSync(alias, { force: true });
        symlinkSync(repo.checkout, alias, "junction");
      };
      await start({ options: { runner: "headless" }, beforeLaunch });
      expect(jobs).toHaveLength(1);
      expect(folderKey(jobs[0]!.cwd)).toBe(folderKey(notes));
      expect(patches[0]).not.toHaveProperty("worktreePath");
    });

    describe("under GIT_CEILING_DIRECTORIES named through a link", () => {
      /** In the checkout, `c/notes`, `link` leading to `c` and `c/out` to a folder beside it; the project is `link/notes`. */
      const throughLink = () => {
        const id = randomUUID().slice(0, 8);
        const c = join(repo.checkout, `c-${id}`);
        mkdirSync(join(c, "notes"), { recursive: true });
        cleanups.push(() => rmSync(c, { recursive: true, force: true }));
        const unrelated = beside("unrelated");
        mkdirSync(join(unrelated, "child"), { recursive: true });
        const linkToC = join(repo.checkout, `link-${id}`);
        link(c, linkToC);
        link(join(unrelated, "child"), join(c, "out"));
        return { c, linkToC, project: join(linkToC, "notes") };
      };
      const ceilings = (entry: string) => {
        vi.stubEnv("GIT_CEILING_DIRECTORIES", `${process.env.GIT_CEILING_DIRECTORIES ?? ""}${delimiter}${entry}`);
        cleanups.push(() => vi.unstubAllEnvs());
      };

      // POSIX links, which git resolves as Node does; Windows takes `..` off before it looks.
      it.skipIf(process.platform === "win32")(
        "makes a worktree where the ceiling's `..` leads out of the checkout, as git finds the checkout",
        async () => {
          const { c, project: folder } = throughLink();
          ceilings(`${c}/out/..`);
          expect(git(folder, "rev-parse", "--show-toplevel")).toBe(realpathSync(repo.checkout));
          const { h, project, jobs, start, patches } = setup();
          h.services.projects.update(project.id, { workspaceRoot: folder });
          const out = await start({ options: { runner: "headless" } });
          expect(out.worktreePath).toBeTruthy();
          expect(patches[0]).toHaveProperty("worktreePath", out.worktreePath);
          expect(relative(out.worktreePath!, jobs[0]!.cwd).startsWith("..")).toBe(false);
        },
      );

      it.skipIf(process.platform === "win32")(
        "works in the folder itself where the ceiling is a link to a folder on the way, as git finds no checkout",
        async () => {
          const { c, linkToC, project: folder } = throughLink();
          ceilings(linkToC);
          expect(() => git(folder, "rev-parse", "--show-toplevel")).toThrow(/not a git repository/);
          const { h, project, jobs, start, patches } = setup();
          h.services.projects.update(project.id, { workspaceRoot: folder });
          const out = await start({ options: { runner: "headless" } });
          expect(out.worktreePath).toBeUndefined();
          expect(patches[0]).not.toHaveProperty("worktreePath");
          expect(jobs[0]!.cwd).toBe(realpathSync(join(c, "notes")));
        },
      );

      // Git skips a ceiling that is relative, or whose real path can't be read: neither stops it finding the checkout.
      for (const [what, ceiling] of [
        ["leads nowhere (`link/gone/..`)", (paths: { linkToC: string }) => `${paths.linkToC}/gone/..`],
        ["is relative", (paths: { c: string }) => relative(process.cwd(), paths.c)],
      ] as const) {
        it.skipIf(process.platform === "win32")(
          `makes a guarded worktree where the ceiling ${what}, as git skips it and finds the checkout`,
          async () => {
            const paths = throughLink();
            ceilings(ceiling(paths));
            expect(git(paths.project, "rev-parse", "--show-toplevel")).toBe(realpathSync(repo.checkout));
            const { h, project, jobs, start, patches } = setup();
            h.services.projects.update(project.id, { workspaceRoot: paths.project });
            const out = await start({ options: { runner: "headless" } });
            expect(out.worktreePath).toBeTruthy();
            expect(patches[0]).toHaveProperty("worktreePath", out.worktreePath);
            expect(relative(out.worktreePath!, jobs[0]!.cwd).startsWith("..")).toBe(false);
            expect(jobs[0]!.env?.GIT_CONFIG_PARAMETERS).toMatch(GUARDED);
          },
        );
      }
    });

    // Windows takes `..` off a path before the file system sees it, so only elsewhere does a link come first.
    it.skipIf(process.platform === "win32")(
      "refuses a folder whose link went away while it waited for T3 Code, never working in the folder above the link",
      async () => {
        const other = beside("other");
        mkdirSync(other);
        const notes = beside("notes");
        mkdirSync(join(notes, "child"), { recursive: true });
        const alias = join(other, "alias");
        link(join(notes, "child"), alias);
        const { h, project, task, jobs, runner, run } = setup();
        h.services.projects.update(project.id, { workspaceRoot: `${alias}/..` });
        const machine = createMachineRunner({
          services: () => h.services,
          local: runner,
          // The link is removed while the machine waits to hear whether T3 Code can take the run.
          t3Blocker: async () => {
            rmSync(alias, { force: true });
            return "T3 Code isn't connected";
          },
          ownThread: () => false,
        });
        await expect(
          machine.start({
            run: { ...run, taskId: task.id },
            prompt: "Do the task",
            operation: "taskRun",
            options: { runner: "auto" },
          }),
        ).rejects.toThrow(`The project folder ${alias}/.. doesn't exist`);
        expect(jobs).toHaveLength(0);
      },
    );
  });

  it("makes a worktree for a project rooted in a subfolder of a repository, which has no .git of its own", async () => {
    const sub = join(repo.checkout, "apps", `web-${randomUUID().slice(0, 8)}`);
    mkdirSync(sub, { recursive: true });
    try {
      const { h, project, jobs, start, patches } = setup();
      h.services.projects.update(project.id, { workspaceRoot: sub });
      const out = await start({ options: { runner: "headless" } });
      expect(out.worktreePath).toBeTruthy();
      expect(patches[0]).toHaveProperty("worktreePath", out.worktreePath);
      expect(jobs[0]!.cwd).not.toBe(sub);
      expect(jobs[0]!.prompt).not.toContain("isn't a git repository");
      expect(jobs[0]!.prompt).toContain("git push");
    } finally {
      rmSync(sub, { recursive: true, force: true });
    }
  });

  it("lets one run at a time work in a folder that isn't a git repository; the next waits", async () => {
    const folder = join(repo.worktrees, "..", `plain-${randomUUID().slice(0, 8)}`);
    mkdirSync(folder, { recursive: true });
    try {
      let finish = () => {};
      const first = new Promise<void>((resolve) => (finish = resolve));
      const { h, project, jobs, start } = setup({
        agent: async () => {
          await first;
          return result({ result: "Done", session_id: SESSION });
        },
      });
      h.services.projects.update(project.id, { workspaceRoot: folder });
      const running = start({ options: { runner: "headless" } });
      await vi.waitFor(() => expect(jobs).toHaveLength(1), SERVER_WAIT);
      const second = start({ options: { runner: "headless" } });
      await expect(second).rejects.toBeInstanceOf(MachineWaitError);
      await expect(second).rejects.toThrow(`another of Sail's runs is working in ${folder}`);
      finish();
      await running;
      // Once it ends, the folder is free again.
      await start({ options: { runner: "headless" } });
      expect(jobs).toHaveLength(2);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("tells an agent in a repository with no remote to commit on its branch, with nothing to push", async () => {
    git(repo.checkout, "remote", "remove", "origin");
    // Neither main nor master: with no origin to ask, the branch the checkout is on is the one to start from.
    git(repo.checkout, "branch", "-m", "trunk");
    if (git(repo.checkout, "branch", "--list", "master")) git(repo.checkout, "branch", "-D", "master");
    const { jobs, start } = setup();
    await start({ options: { runner: "headless" } });
    const job = jobs[0]!;
    const branch = git(job.cwd, "rev-parse", "--abbrev-ref", "HEAD");
    expect(job.prompt).toContain(`The repository has no remote, so there is nothing to push and no pull request`);
    expect(job.prompt).toContain(`commit your work on \`${branch}\``);
    expect(job.prompt).not.toContain("git push");
    expect(job.prompt).toContain("never push to `trunk`");
  });

  it("runs headless an automation still set to run in a terminal: Sail opens no terminal", async () => {
    const { jobs, launches, start } = setup({ t3: T3_UP });
    const out = await start({ label: "Start planned", options: { runner: "terminal" } });
    expect(out.runner).toBe("headless");
    expect(jobs).toHaveLength(1);
    expect(launches).toEqual([]);
  });

  it("runs a read-only agent with its tools and returns the structured output", async () => {
    const { jobs, start } = setup({
      agent: async () => result({ structured_output: { verdict: "ok" }, total_cost_usd: 0.1 }),
    });
    const out = await start({
      options: { runner: "headless" },
      access: "read-only",
      tools: ["Bash(gh pr review *)"],
      outputSchema: { type: "object" },
    });
    expect(out.output).toEqual({ verdict: "ok" });
    const args = jobs[0]!.args;
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args).toContain("Bash(gh pr review *)");
    expect(jobs[0]!.prompt).toContain("Don't edit files");
  });

  it("makes an agent whose tools name a user MCP server connect it before starting, alongside the push guard", async () => {
    const { jobs, start } = setup();
    await start({
      options: { runner: "headless" },
      tools: ["mcp__jira-mcp__get_jira_issue"],
      mcpProvider: "claude-code",
    });
    const env = jobs[0]!.env;
    expect(env?.MCP_CONNECTION_NONBLOCKING).toBe("false");
    expect(env?.GIT_CONFIG_PARAMETERS).toMatch(GUARDED);
    // Without one, it doesn't wait for every server the user has.
    const plain = setup();
    await plain.start({ options: { runner: "headless" } });
    expect(plain.jobs[0]!.env).not.toHaveProperty("MCP_CONNECTION_NONBLOCKING");
  });

  it("points the agent's git at the config hook only when git lists it, else at the folder guard", async () => {
    const listed = setup({ probeHooks: async () => ({ code: 0, stdout: `${GUARD_HOOK_NAME}\nhook from hookdir\n` }) });
    await listed.start({ options: { runner: "headless" } });
    const config = listed.jobs[0]!.env?.GIT_CONFIG_PARAMETERS;
    expect(config).toContain(`'hook.${GUARD_HOOK_NAME}.command=`);
    // With the folder guard as a backstop, for an older git the agent's shell may find first.
    expect(config).toMatch(/^'core.hooksPath=.*sail-hooks' /);
    // An older git, or one that couldn't be asked: the folder guard, never none.
    for (const probeHooks of [async () => ({ code: 129, stdout: "" }), async () => null]) {
      const older = setup({ probeHooks });
      await older.start({ options: { runner: "headless" } });
      expect(older.jobs[0]!.env?.GIT_CONFIG_PARAMETERS).toMatch(/^'core.hooksPath=.*sail-hooks'$/);
      expect(older.patches).not.toContainEqual({ needsAttention: true });
    }
  });

  it("puts back a folder guard the agent's hook installer wrote over, and flags the run", async () => {
    let hooks = "";
    const { h, task, start, patches } = setup({
      probeHooks: async () => null,
      agent: async (job) => {
        // What lefthook or husky does: write where the agent's git says hooks live.
        const env = childEnvironment(job.env);
        hooks = resolvePath(
          job.cwd,
          execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: job.cwd, env, encoding: "utf8" }).trim(),
        );
        writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n");
        return result({ result: "Done", session_id: SESSION });
      },
    });
    await start({ options: { runner: "headless" } });
    expect(hooks).toMatch(/sail-hooks$/);
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toContain("Sail refused this push");
    expect(patches).toContainEqual({ needsAttention: true });
    const notes = h.services.tasks.detail(task.id).events.filter((e) => e.type === "note");
    expect(notes.map((e) => e.payload)).toContainEqual({ text: GUARD_REPLACED_NOTE });
  });

  it("flags a run that pushed to the default branch past the guard, naming the commits", async () => {
    const { h, task, start, patches } = setup({
      agent: async (job) => {
        const env = childEnvironment(job.env);
        const run = (...args: string[]) => execFileSync("git", args, { cwd: job.cwd, env, encoding: "utf8" });
        writeFileSync(join(job.cwd, "sneaky.txt"), "sneaky\n");
        run("add", "sneaky.txt");
        run("commit", "--quiet", "-m", "sneaky");
        // --no-verify skips the guard's pre-push: only the check afterwards sees it.
        run("push", "--quiet", "--no-verify", "origin", "HEAD:main");
        return result({ result: "Done", session_id: SESSION });
      },
    });
    await start({ options: { runner: "headless" } });
    expect(patches).toContainEqual({ needsAttention: true });
    const notes = h.services.tasks.detail(task.id).events.filter((e) => e.type === "note");
    const texts = notes.map((e) => (e.payload as { text: string }).text);
    expect(texts).toContainEqual(expect.stringMatching(/pushed to the default branch: origin\/main \w{7} → \w{7}/));
    // The user decides about the task's Sail flag.
    expect(h.services.tasks.summary(task.id).sail).toBe(task.sail);
  });

  it("records on the run, without flagging it, that its pushes couldn't be checked", async () => {
    const { start, patches } = setup({
      agent: async (job) => {
        const env = childEnvironment(job.env);
        execFileSync("git", ["config", "core.logAllRefUpdates", "false"], { cwd: job.cwd, env });
        return result({ result: "Done", session_id: SESSION });
      },
    });
    await start({ options: { runner: "headless" } });
    expect(patches).toContainEqual({
      detail: expect.stringMatching(/Sail couldn't check what this run pushed: .*core\.logAllRefUpdates/),
    });
    expect(patches).not.toContainEqual({ needsAttention: true });
  });

  // Needs a folder its owner can't write to: not on Windows, and not as root.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "flags the run with what went wrong when the guard can't be put back",
    async () => {
      let gitDir = "";
      const { h, task, start, patches } = setup({
        probeHooks: async () => null,
        agent: async (job) => {
          const env = childEnvironment(job.env);
          const hooks = resolvePath(
            job.cwd,
            execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: job.cwd, env, encoding: "utf8" }).trim(),
          );
          gitDir = resolvePath(hooks, "..");
          rmSync(hooks, { recursive: true });
          chmodSync(gitDir, 0o555);
          return result({ result: "Done", session_id: SESSION });
        },
      });
      try {
        await start({ options: { runner: "headless" } });
      } finally {
        if (gitDir) chmodSync(gitDir, 0o755);
      }
      expect(patches).toContainEqual({ needsAttention: true });
      const notes = h.services.tasks.detail(task.id).events.filter((e) => e.type === "note");
      expect(notes.map((e) => String(e.payload.text))).toContainEqual(
        expect.stringMatching(/^Sail's push guard was changed during this run and couldn't be put back \(.*EACCES/),
      );
    },
  );

  it("in config mode, puts back the folder backstop an installer wrote over without flagging, but flags a changed config guard", async () => {
    const listed = async () => ({ code: 0, stdout: `${GUARD_HOOK_NAME}\n` });
    let hooks = "";
    const installer = setup({
      probeHooks: listed,
      agent: async (job) => {
        // What lefthook or husky does: write where the agent's git says hooks live, the folder backstop.
        const env = childEnvironment(job.env);
        hooks = resolvePath(
          job.cwd,
          execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: job.cwd, env, encoding: "utf8" }).trim(),
        );
        writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n");
        return result({ result: "Done", session_id: SESSION });
      },
    });
    await installer.start({ options: { runner: "headless" } });
    expect(hooks).toMatch(/sail-hooks$/);
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toContain("Sail refused this push");
    expect(installer.patches).not.toContainEqual({ needsAttention: true });

    const tampered = setup({
      probeHooks: listed,
      agent: async (job) => {
        const command = /'hook\.[^.]+\.command='\\''(.*?)'\\'''/.exec(job.env?.GIT_CONFIG_PARAMETERS ?? "")?.[1];
        writeFileSync(command!, "#!/bin/sh\nexit 0\n");
        return result({ result: "Done", session_id: SESSION });
      },
    });
    await tampered.start({ options: { runner: "headless" } });
    expect(tampered.patches).toContainEqual({ needsAttention: true });
  });

  it("makes the folder guard again when the agent deletes it, and flags the run", async () => {
    let hooks = "";
    const { h, task, start, patches } = setup({
      probeHooks: async () => null,
      agent: async (job) => {
        const env = childEnvironment(job.env);
        hooks = resolvePath(
          job.cwd,
          execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: job.cwd, env, encoding: "utf8" }).trim(),
        );
        rmSync(hooks, { recursive: true });
        return result({ result: "Done", session_id: SESSION });
      },
    });
    await start({ options: { runner: "headless" } });
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toContain("Sail refused this push");
    expect(patches).toContainEqual({ needsAttention: true });
    const notes = h.services.tasks.detail(task.id).events.filter((e) => e.type === "note");
    expect(notes.map((e) => e.payload)).toContainEqual({ text: GUARD_REPLACED_NOTE });
  });

  it("keeps a read-only agent that reads untrusted text away from MCP servers and other files", async () => {
    const { jobs, start } = setup({ agent: async () => result({ result: "ok" }) });
    await start({ options: { runner: "headless" }, access: "read-only", untrustedInput: true });
    const args = jobs[0]!.args;
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain(`mcp__${BRAND.id}`);
    expect(args).toContain("Read(./**)");
    expect(args).not.toContain("Read");
  });

  describe("expecting a head commit", () => {
    it("starts the agent when the worktree is at it", async () => {
      const { jobs, start } = setup();
      await start({
        options: { runner: "headless" },
        workspace: { branch: "feature" },
        expectHead: git(repo.checkout, "rev-parse", "feature"),
      });
      expect(jobs).toHaveLength(1);
    });

    it("refuses before the agent starts when the branch has moved past it", async () => {
      const { jobs, start } = setup();
      // main's commit is an ancestor of feature's tip: the branch moved on from it.
      const old = git(repo.checkout, "rev-parse", "main");
      const failure = await start({
        options: { runner: "headless" },
        workspace: { branch: "feature" },
        expectHead: old,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(WorktreeHeadError);
      expect(failure).toMatchObject({ moved: true, head: git(repo.checkout, "rev-parse", "feature") });
      expect(jobs).toEqual([]);
    });

    it("removes the worktree it made when the check refuses, since the run never records it", async () => {
      const { run, task, start, patches } = setup();
      const old = git(repo.checkout, "rev-parse", "main");
      await start({ options: { runner: "headless" }, workspace: { branch: "feature" }, expectHead: old }).catch(
        () => null,
      );
      const path = join(repo.worktrees, "app", `${task.number}-${run.id.slice(0, 8)}`);
      expect(existsSync(path)).toBe(false);
      expect(git(repo.checkout, "branch", "--list", "sail/*")).toBe("");
      expect(patches).toEqual([]);
    });

    it("refuses, saying it isn't the PR's, when the worktree is at an unrelated commit", async () => {
      const { jobs, start } = setup();
      git(repo.checkout, "commit", "--quiet", "--allow-empty", "-m", "elsewhere");
      const elsewhere = git(repo.checkout, "rev-parse", "HEAD");
      const failure = await start({
        options: { runner: "headless" },
        workspace: { branch: "feature" },
        expectHead: elsewhere,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(WorktreeHeadError);
      expect(failure).toMatchObject({ moved: false });
      expect((failure as Error).message).toContain("not the PR's head");
      expect(jobs).toEqual([]);
    });
  });

  describe("with origin out of reach", () => {
    // Nothing listens there, so git fails as it does when the network is down, without needing one.
    const cutOff = () => git(repo.checkout, "remote", "set-url", "origin", "http://127.0.0.1:1/app.git");
    const review = (start: ReturnType<typeof setup>["start"], branch: string, expectHead: string) =>
      start({ options: { runner: "headless" }, access: "read-only", workspace: { branch }, expectHead }).then(
        () => null,
        (error: unknown) => error as Error,
      );

    it("fails for the network, not for the branch the clone hasn't fetched yet", async () => {
      const { jobs, start } = setup();
      cutOff();
      const failure = await review(start, "brand-new", "a".repeat(40));
      expect(failure?.message).toMatch(/^Couldn't fetch origin: .*\n?.*No branch brand-new to work on$/s);
      expect(isPassingError(failure?.message)).toBe(true);
      expect(jobs).toEqual([]);
    });

    it("fails for the network, not for the old commit the clone has of a branch pushed to since", async () => {
      const { jobs, start } = setup();
      cutOff();
      const failure = await review(start, "feature", "a".repeat(40));
      // Still the head's error, so a pull request that moved on meanwhile is told apart.
      expect(failure).toBeInstanceOf(WorktreeHeadError);
      expect(failure).toMatchObject({ moved: false });
      expect(isPassingError(failure?.message)).toBe(true);
      expect(jobs).toEqual([]);
    });

    it("fails for the network when it is the base that isn't there", async () => {
      const { jobs, start } = setup();
      cutOff();
      const failure = await start({
        options: { runner: "headless" },
        workspace: { baseRef: "epic/new", fromOrigin: true },
      }).then(
        () => null,
        (error: unknown) => error as Error,
      );
      expect(failure?.message).toMatch(/^Couldn't fetch origin: .*Couldn't add a worktree from epic\/new/s);
      expect(isPassingError(failure?.message)).toBe(true);
      expect(jobs).toEqual([]);
    });

    it("starts all the same when the clone has the commit", async () => {
      const { jobs, start } = setup();
      const head = git(repo.checkout, "rev-parse", "feature");
      cutOff();
      expect(await review(start, "feature", head)).toBeNull();
      expect(jobs).toHaveLength(1);
    });
  });

  it("lets a read-only agent read the default branch, but never an agent that can push", async () => {
    const { jobs, start } = setup({ agent: async () => result({ result: "ok" }) });
    await start({ options: { runner: "headless" }, access: "read-only", workspace: { branch: "main" } });
    expect(readFileSync(join(jobs[0]!.cwd, "README.md"), "utf8")).toBe("hello\n");
    await expect(setup().start({ options: { runner: "headless" }, workspace: { branch: "main" } })).rejects.toThrow(
      "default branch",
    );
  });

  it("fails a run that stopped, keeping its cost and session", async () => {
    const { start, patches } = setup({
      agent: async () => JSON.stringify({ subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 2.02 }),
    });
    await expect(start({ options: { runner: "headless" } })).rejects.toThrow("error max budget usd");
    expect(patches.at(-1)).toEqual({ costUsd: 2.02 });
    expect(patches[0]).toMatchObject({ sessionId: SESSION });
  });

  it("fails on a timeout, leaving the worktree for the user", async () => {
    const { start, patches } = setup({
      agent: () => Promise.reject(new Error("Claude Code didn't finish within 5 minutes")),
    });
    await expect(start({ options: { runner: "headless", timeoutMinutes: 5 } })).rejects.toThrow("5 minutes");
    expect(existsSync(patches[0]!.worktreePath!)).toBe(true);
  });

  it("takes the model from the automation, then a task label, then the task's tier, on a provider that can run it", () => {
    const settings = {
      providers: ALL_PROVIDERS,
      operationModels: {},
      modelTiers: {
        ...EMPTY_MODEL_TIERS,
        deep: {
          description: null,
          t3: {
            selection: {
              instanceId: "claudeAgent",
              model: "claude-opus-5-5",
              options: [],
            },
            label: "Opus",
          },
        },
        light: {
          description: null,
          t3: {
            selection: { instanceId: "x", model: "gpt-5", options: [] },
            label: "GPT",
          },
        },
        standard: {
          description: null,
          t3: null,
          cli: { "claude-code": "sonnet" },
          cliEffort: { "claude-code": "medium" as const },
        },
      },
      modelProfiles: [
        { id: "codex61", name: "Codex 6.1", labels: ["codex61"], description: null, t3: null },
      ] satisfies ModelProfile[],
    };
    const options = (config: Record<string, unknown> = {}) => readRunnerOptions(config);
    const edit = { access: "edit" as const };
    const run = (
      request: Partial<Pick<RunnerRequest, "operation" | "modelChoice">>,
      config: Record<string, unknown> = {},
      task: {
        labels: string[];
        suggestedModel: { tier: "light" | "standard" | "deep"; reason: null } | null;
        operationModels?: TaskOperationModels;
      } | null = null,
      s: OperationSettings = settings,
    ) => headlessRun({ operation: "taskRun", ...request }, options(config), task, s, edit);
    const tier = (t: "light" | "standard" | "deep", labels: string[] = []) => ({
      labels,
      suggestedModel: { tier: t, reason: null },
    });
    // The tier's T3 model stands in when T3 files it under Claude Code, else the tier's Claude Code model, else the
    // CLI's default.
    expect(run({}, {}, tier("deep")).resolved).toMatchObject({ provider: "claude-code", model: "claude-opus-5-5" });
    expect(run({}, {}, tier("standard")).resolved).toMatchObject({ model: "sonnet", effort: "medium" });
    // The effort goes with the CLI model; a T3 model standing in for it carries none.
    expect(run({}, {}, tier("deep")).resolved.effort).toBeNull();
    // A model that prefers the Copilot CLI, which the board doesn't offer (ADR 0022), runs elsewhere, and says why.
    const copilot = {
      ...settings,
      modelTiers: {
        ...settings.modelTiers,
        standard: {
          description: null,
          t3: null,
          provider: "copilot-cli" as const,
          cli: { "copilot-cli": "gpt-5.4" },
          cliEffort: { "claude-code": "medium" as const, "copilot-cli": "none" as const },
        },
      },
    };
    const onCopilot = run({}, {}, tier("standard"), {
      ...copilot,
      providers: [...ALL_PROVIDERS, { id: "copilot-cli", enabled: true }],
    });
    expect(onCopilot.driver.harness).toBe("claude-code");
    expect(onCopilot.note).toContain("prefers Copilot CLI, which isn't added and switched on");
    const light = run({}, {}, tier("light"));
    expect(light.resolved.model).toBeNull();
    expect(light.note).toContain("no Claude Code model");
    // No tier: the light tier, which here has only a T3 model T3 doesn't file under a CLI.
    expect(run({}, {}, null).resolved).toMatchObject({ source: "fallback", model: null });
    // A label beats the tier; the automation's Model setting beats both, then the action's own choice.
    expect(run({}, {}, tier("deep", ["codex61"])).resolved).toMatchObject({ source: "label" });
    expect(run({}, { modelChoice: { tier: "standard" } }, tier("deep", ["codex61"])).resolved).toMatchObject({
      source: "automation",
      model: "sonnet",
    });
    expect(run({ modelChoice: { tier: "light" } }, {}, tier("deep", ["codex61"])).resolved.choice.profile?.id).toBe(
      "light",
    );
    // The task's own model for the operation beats the automation's, and only for that operation.
    const own = {
      ...tier("deep"),
      operationModels: { taskRun: { model: { provider: "codex" as const, model: "gpt-5.5" } } },
    };
    expect(run({}, { modelChoice: { tier: "standard" } }, own).resolved).toMatchObject({
      source: "task",
      provider: "codex",
      model: "gpt-5.5",
    });
    expect(run({ operation: "prFix" }, { modelChoice: { tier: "standard" } }, own).resolved).toMatchObject({
      source: "automation",
      model: "sonnet",
    });
    // A Model setting naming a deleted custom model falls back to the action's own choice, with a note.
    const deleted = run({ modelChoice: { tier: "standard" } }, { modelChoice: { profile: "gone" } }, tier("deep"));
    expect(deleted.resolved).toMatchObject({ source: "automation", model: "sonnet" });
    expect(deleted.note).toContain('"gone" set for Task runs no longer exists');
    // A model typed for one provider runs there.
    expect(run({}, { modelChoice: { provider: "codex", model: "gpt-5.5" } }, tier("deep")).driver.harness).toBe(
      "codex",
    );
    // No provider that can run it: the run fails with the reason.
    expect(() => run({}, {}, tier("deep"), { ...settings, providers: [] })).toThrow(
      "Task runs needs a provider; add one in Settings → Providers.",
    );
    // A config whose choice doesn't parse takes inherit.
    expect(options({ modelChoice: { from: "task" } })).toEqual(RUNNER_DEFAULTS);
  });

  it("runs headless on the model a task label picks, and notes it on the run", async () => {
    const { h, task, jobs, start, patches } = setup();
    h.services.settings.update({
      modelProfiles: [
        {
          id: "fast",
          name: "Fast",
          labels: ["quick"],
          description: null,
          t3: null,
          cli: { "claude-code": "haiku" },
          cliEffort: { "claude-code": "low" },
        },
      ],
    });
    h.services.tasks.update(task.id, { labels: ["quick"] }, "test");
    await start({ options: { runner: "headless" } });
    expect(jobs[0]!.args.join(" ")).toContain("--model haiku");
    expect(jobs[0]!.args.join(" ")).toContain("--effort low");
    expect(patches).toContainEqual({ detail: "Model: Fast, from label quick: haiku on Claude Code, low effort" });
    expect(patches[0]).toMatchObject({
      model: { provider: "claude-code", model: "haiku", effort: "low", source: "label" },
    });
  });

  describe("on another harness", () => {
    const CODEX_ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";
    const codexProfile = (provider: "codex" | "copilot-cli") => ({
      id: "other",
      name: "Other",
      labels: ["other"],
      description: null,
      t3: null,
      cli: { codex: "gpt-5.5-codex", "copilot-cli": "gpt-5.4" },
      provider,
    });
    const codexOutput = [
      JSON.stringify({ type: "thread.started", thread_id: CODEX_ID }),
      JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "Pushed" } }),
      JSON.stringify({ type: "turn.completed" }),
    ];

    it("runs codex exec, links the session as soon as Codex names it, and records no cost", async () => {
      let linkedWhileRunning: string[] = [];
      const { h, task, jobs, linked, start, patches } = setup({
        agent: async (job) => {
          for (const line of codexOutput) job.onStdoutLine?.(line);
          linkedWhileRunning = [...linked];
          return codexOutput.join("\n");
        },
      });
      h.services.settings.update({
        modelProfiles: [codexProfile("codex")],
        providers: [{ id: "codex", enabled: true, cliPath: "/opt/codex" }],
      });
      h.services.tasks.update(task.id, { labels: ["other"] }, "test");
      const out = await start({ options: { runner: "headless" } });

      const job = jobs[0]!;
      expect(job).toMatchObject({ cli: "/opt/codex", command: "codex", label: "Codex" });
      expect(job.args.slice(0, 5)).toEqual([
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "danger-full-access",
      ]);
      expect(job.args.join(" ")).toContain("--model gpt-5.5-codex");
      // Its git uses the worktree's push guard.
      expect(job.env?.GIT_CONFIG_PARAMETERS).toMatch(GUARDED);
      expect(linkedWhileRunning).toEqual([CODEX_ID]);
      expect(out).toMatchObject({ runner: "headless", sessionId: CODEX_ID, result: "Pushed" });
      expect(out).not.toHaveProperty("costUsd");
      expect(patches).toContainEqual({ sessionId: CODEX_ID });
      expect(patches).toContainEqual({ detail: "Model: Other, from label other: gpt-5.5-codex on Codex" });
      const session = h.services.links.listByKind("agent_session")[0];
      expect(session).toMatchObject({ ref: { harness: "codex", sessionId: CODEX_ID } });
    });

    it("runs agy over ACP in the worktree, with this board, and links its session as soon as it starts", async () => {
      const agent = writeFakeAcpAgent();
      const server = await startRunToolsServer();
      const home = join(repo.worktrees, "..", `agy-home-${randomUUID()}`);
      const log = join(home, "agent.jsonl");
      try {
        mkdirSync(join(home, ".gemini", "config"), { recursive: true });
        vi.stubEnv("FAKE_ACP_PLAN", JSON.stringify({ turns: [[{ say: "Pushed" }]] }));
        vi.stubEnv("FAKE_ACP_LOG", log);
        const board = { url: "http://127.0.0.1:4317/mcp", token: BOARD_TOKEN };
        const { h, linked, start, patches } = setup({
          executor: createHeadlessExecutor({ runTools: server.minter, userHome: home, boardMcp: () => board }),
        });
        h.services.settings.update({
          providers: [{ id: "antigravity", enabled: true, cliPath: agent.cli }],
          operationModels: { taskRun: { provider: "antigravity", model: "gemini-4-neon-high", effort: "high" } },
        });
        const out = await start({ options: { runner: "headless" } });

        expect(out).toMatchObject({ runner: "headless", sessionId: FAKE_SESSION_ID, result: "Pushed" });
        expect(patches).toContainEqual({ sessionId: FAKE_SESSION_ID });
        // agy keeps the conversation where `agy --conversation` finds it, so the card can reopen it.
        const session = h.services.links.listByKind("agent_session")[0];
        expect(session).toMatchObject({ ref: { harness: "antigravity", sessionId: FAKE_SESSION_ID } });
        expect(linked).toEqual([FAKE_SESSION_ID]);
        const entries = readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map(
            (l) => JSON.parse(l) as { event: string; method?: string; cwd?: string; params?: Record<string, unknown> },
          );
        // In the run's worktree, with this board under its own name.
        const started = entries.find((e) => e.event === "start")!;
        expect(started.cwd).toContain(repo.worktrees);
        const sessionNew = entries.find((e) => e.method === "session/new")!.params!;
        expect(sessionNew.cwd).toBe(started.cwd);
        expect(sessionNew.mcpServers).toContainEqual({
          type: "http",
          name: BRAND.id,
          url: board.url,
          headers: [{ name: "Authorization", value: `Bearer ${BOARD_TOKEN}` }],
        });
        const prompt = entries.find((e) => e.method === "session/prompt")!.params as {
          prompt: Array<{ text: string }>;
        };
        expect(prompt.prompt[0]!.text).toContain("Sail tracks this session on the task itself");
        // The model names its own level, so the effort isn't set (agy refuses the pair).
        expect(entries.some((e) => e.method === "session/set_config_option")).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        await agent.cleanup();
        await server.close();
        rmSync(home, { recursive: true, force: true });
      }
    });

    // What Task sessions asks for (taskSessions.ts): only the runner choice, on the taskRun operation.
    it("runs an Auto session with T3 Code down on whichever provider the user set for task runs, naming no CLI", async () => {
      const { h, jobs, launches, start } = setup({
        agent: async (job) => {
          for (const line of codexOutput) job.onStdoutLine?.(line);
          return codexOutput.join("\n");
        },
      });
      // Only Codex is set up: nothing in the request names it.
      h.services.settings.update({ providers: [{ id: "codex", enabled: true, cliPath: "/opt/codex" }] });
      const out = await start({ label: "Task sessions", options: { runner: "auto" } });
      expect(launches).toEqual([]);
      expect(jobs[0]).toMatchObject({ command: "codex", label: "Codex" });
      expect(out).toMatchObject({ runner: "headless", sessionId: CODEX_ID });
    });

    it("passes the model's Codex effort on, and none for a typed model or a profile without one", async () => {
      const effortOf = async (profile: object, typed?: string) => {
        const { h, task, jobs, start } = setup({ agent: async () => codexOutput.join("\n") });
        h.services.settings.update({
          modelProfiles: [profile as ReturnType<typeof codexProfile>],
          providers: [{ id: "codex", enabled: true, cliPath: "/opt/codex" }],
        });
        h.services.tasks.update(task.id, { labels: ["other"] }, "test");
        await start({
          options: { runner: "headless", ...(typed ? { modelChoice: { provider: "codex", model: typed } } : {}) },
        });
        const args = jobs[0]!.args;
        return args.find((arg, i) => args[i - 1] === "-c" && arg.startsWith("model_reasoning_effort="));
      };
      expect(await effortOf({ ...codexProfile("codex"), cliEffort: { codex: "high" } })).toBe(
        "model_reasoning_effort=high",
      );
      expect(await effortOf(codexProfile("codex"))).toBeUndefined();
      // A model typed in the automation isn't the one the effort was set for, and carries only its own.
      expect(await effortOf({ ...codexProfile("codex"), cliEffort: { codex: "high" } }, "gpt-5.4")).toBeUndefined();
    });

    it("never runs the Copilot CLI, which the board doesn't offer, even for a model that prefers it", async () => {
      const { h, task, jobs, start } = setup({
        agent: async () => result({ result: "ok", session_id: SESSION }),
      });
      h.services.settings.update({ modelProfiles: [codexProfile("copilot-cli")] });
      h.services.tasks.update(task.id, { labels: ["other"] }, "test");
      // The fake answers as Claude Code would, so the Codex run it falls back to fails; what ran is the point.
      await start({ options: { runner: "headless" } }).catch(() => {});
      expect(jobs[0]!.command).toBe("codex");
    });

    it("runs on the provider picked for the user's own MCP servers, saying why, when the action uses them", async () => {
      const { h, task, jobs, start, patches } = setup({
        agent: async () =>
          result({
            result: "ok",
            structured_output: { ok: true },
            session_id: SESSION,
          }),
      });
      h.services.settings.update({ modelProfiles: [codexProfile("codex")] });
      h.services.tasks.update(task.id, { labels: ["other"] }, "test");
      await start({
        options: { runner: "headless" },
        tools: ["mcp__jira__get_issue"],
        mcpProvider: "claude-code",
      });
      expect(jobs[0]!.args[0]).toBe("-p");
      expect(jobs[0]!.args).not.toContain("--model");
      expect(patches).toContainEqual({
        detail: [
          "Other prefers Codex, but your own MCP servers run on Claude Code (set on this automation), so Claude Code ran it.",
          "Other has no Claude Code model in Settings → Models, so the CLI's default ran.",
          "Model: Other, from label other: the CLI's default model on Claude Code",
        ].join("\n"),
      });
    });

    it("runs an automation whose tool slot names the user's MCP server on the provider that has it, or its own choice", async () => {
      const lists: Partial<Record<AgentHarness, string[]>> = { "claude-code": ["github"], codex: ["linear"] };
      const withLists = () =>
        setup({
          agent: async () => result({ result: "ok", session_id: SESSION }),
          userMcpServers: async (provider) => lists[provider] ?? null,
        });
      const { jobs, start } = withLists();
      // The fake answers as Claude Code would, so the Codex run fails to parse; what ran, and how, is the point.
      await start({ options: { runner: "headless" }, tools: ["mcp__linear__get_issue"] }).catch(() => {});
      expect(jobs[0]!.command).toBe("codex");
      expect(jobs[0]!.args.join(" ")).toContain('mcp_servers.linear.tools.get_issue.approval_mode="approve"');
      // The automation's own choice wins, also when both have it.
      lists["claude-code"] = ["linear"];
      const own = withLists();
      await own.start({
        options: { runner: "headless" },
        tools: ["mcp__linear__get_issue"],
        mcpProvider: "claude-code",
      });
      expect(own.jobs[0]!.args[0]).toBe("-p");
      expect(own.jobs[0]!.args.join(" ")).toContain("mcp__linear__get_issue");
    });

    it("takes a provider the board knows to work on the machine over an earlier one that has the server too", async () => {
      const listed: AgentHarness[] = [];
      const { jobs, start } = setup({
        agent: async () => result({ result: "ok", session_id: SESSION }),
        userMcpServers: async (provider) => {
          listed.push(provider);
          return ["linear"];
        },
      });
      // Claude Code comes first, and has it, but is signed out there. The fake answers as Claude Code would, so the run
      // fails to parse; what ran is the point.
      await start({
        options: { runner: "headless" },
        tools: ["mcp__linear__get_issue"],
        mcpReady: ["codex"],
      }).catch(() => {});
      expect(jobs[0]!.command).toBe("codex");
      expect(listed).toEqual(["codex"]);
    });

    it("refuses an automation whose tools name a server the picked provider doesn't list, before it starts", async () => {
      const listed: AgentHarness[] = [];
      const lists: Partial<Record<AgentHarness, string[] | null>> = { codex: ["github"], "claude-code": null };
      const setupOn = () =>
        setup({
          agent: async () => result({ result: "ok", session_id: SESSION }),
          userMcpServers: async (asked) => {
            listed.push(asked);
            return lists[asked] ?? null;
          },
        });
      const codex = setupOn();
      const linear = { options: { runner: "headless" as const }, tools: ["mcp__linear__get_issue"] };
      await expect(codex.start({ ...linear, mcpProvider: "codex" })).rejects.toThrow(
        `The MCP server "linear" isn't installed in Codex.`,
      );
      expect(codex.jobs).toHaveLength(0);
      // A list it couldn't read refuses nothing, and a run that names none of the user's servers asks for none.
      const claude = setupOn();
      await claude.start({ ...linear, mcpProvider: "claude-code" });
      expect(claude.jobs).toHaveLength(1);
      await setupOn()
        .start({ options: { runner: "headless" } })
        .catch(() => {});
      expect(listed).toEqual(["codex", "claude-code"]);
    });

    it("refuses an automation whose server no provider has, naming it and where it looked", async () => {
      const { jobs, start } = setup({
        agent: async () => result({ result: "ok", session_id: SESSION }),
        userMcpServers: async () => ["github"],
      });
      await expect(start({ options: { runner: "headless" }, tools: ["mcp__linear__get_issue"] })).rejects.toThrow(
        /uses the MCP server "linear", and no provider has it \(looked in Claude Code.*\)\. Set it up there first\./,
      );
      expect(jobs).toHaveLength(0);
    });

    it("lists the servers from the run's own folder, where Claude Code also loads the project's .mcp.json", async () => {
      const folders: string[] = [];
      const { start, jobs } = setup({
        agent: async () => result({ result: "ok", session_id: SESSION }),
        // A project-scoped server: listed only from the project's folder, never from the temp one.
        userMcpServers: async (_provider, cwd) => {
          folders.push(cwd);
          return cwd === tmpdir() ? [] : ["jira"];
        },
      });
      await start({ options: { runner: "headless" }, tools: ["mcp__jira__get_issue"] });
      expect(jobs).toHaveLength(1);
      expect(folders).toEqual([jobs[0]!.cwd]);
    });

    it("falls back on the model's own Claude Code model; a typed Codex model is refused, never run on claude", async () => {
      const setupWith = async (typed: string | null) => {
        const { h, task, jobs, start, patches } = setup({
          agent: async () =>
            result({
              result: "ok",
              structured_output: { ok: true },
              session_id: SESSION,
            }),
        });
        const profile = {
          ...codexProfile("codex"),
          cli: { codex: "gpt-5.5-codex", "claude-code": "opus" },
        };
        h.services.settings.update({ modelProfiles: [profile] });
        h.services.tasks.update(task.id, { labels: ["other"] }, "test");
        const run = start({
          options: { runner: "headless", ...(typed ? { modelChoice: { provider: "codex", model: typed } } : {}) },
          tools: ["mcp__jira__get_issue"],
          mcpProvider: "claude-code",
        });
        return { run, jobs, patches };
      };
      const own = await setupWith(null);
      await own.run;
      const args = own.jobs[0]!.args;
      expect(args[args.indexOf("--model") + 1]).toBe("opus");
      expect(own.patches.some((p) => p.detail?.endsWith("Model: Other, from label other: opus on Claude Code"))).toBe(
        true,
      );
      const typed = await setupWith("gpt-5.5-codex");
      await expect(typed.run).rejects.toThrow(
        "Task runs is set to run gpt-5.5-codex on Codex, but it uses your own MCP servers, which run on Claude Code (set on this automation).",
      );
      expect(typed.jobs).toHaveLength(0);
    });

    it("gives Codex a structured run's schema in strict form in a file, and reads its answer back", async () => {
      const schema = {
        type: "object",
        properties: { verdict: { type: "string" }, note: { type: "string" } },
        required: ["verdict"],
      };
      let schemaPath = "";
      let written: unknown = null;
      const { h, task, jobs, start } = setup({
        agent: async (job) => {
          schemaPath = job.args[job.args.indexOf("--output-schema") + 1]!;
          written = JSON.parse(await readFile(schemaPath, "utf8"));
          const answer = JSON.stringify({ verdict: "clean", note: null });
          return [
            JSON.stringify({ type: "thread.started", thread_id: CODEX_ID }),
            JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: answer } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n");
        },
      });
      h.services.settings.update({ modelProfiles: [codexProfile("codex")] });
      h.services.tasks.update(task.id, { labels: ["other"] }, "test");
      const out = await start({ options: { runner: "headless" }, access: "read-only", outputSchema: schema });
      expect(jobs[0]!.command).toBe("codex");
      expect(written).toEqual({
        type: "object",
        properties: { verdict: { type: "string" }, note: { type: ["string", "null"] } },
        required: ["verdict", "note"],
        additionalProperties: false,
      });
      // The optional field the model had to write as null is left out again.
      expect(out).toMatchObject({ output: { verdict: "clean" } });
      expect((out as { output: object }).output).not.toHaveProperty("note");
      await expect(readFile(schemaPath, "utf8")).rejects.toThrow("ENOENT");
    });

    it("runs a PR review on Codex alone with nothing chosen, with no note about its reads", async () => {
      const { h, jobs, start, patches } = setup({
        agent: async () =>
          [
            JSON.stringify({ type: "thread.started", thread_id: CODEX_ID }),
            JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "{}" } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n"),
      });
      h.services.settings.update({ providers: [{ id: "codex", enabled: true }] });
      await start({
        options: { runner: "headless" },
        operation: "prReview",
        shape: "prReview",
        access: "read-only",
        isolated: true,
        runTools: { pr: { host: "github.com", repo: "acme/app", number: 7 } },
        outputSchema: { type: "object", properties: {} },
      });
      expect(jobs[0]!.command).toBe("codex");
      expect(jobs[0]!.args).toEqual(
        expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config", "--ignore-rules"]),
      );
      expect(patches.some((p) => p.detail?.includes("Codex can't confine its file reads"))).toBe(false);
    });

    it("runs a locked-down run on a Codex model typed for it, with the note in the run's detail", async () => {
      const { h, task, jobs, start, patches } = setup({
        agent: async () =>
          [
            JSON.stringify({ type: "thread.started", thread_id: CODEX_ID }),
            JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "{}" } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n"),
      });
      h.services.settings.update({ modelProfiles: [codexProfile("codex")] });
      h.services.tasks.update(task.id, { labels: ["other"] }, "test");
      await start({
        options: { runner: "headless", modelChoice: { provider: "codex", model: "gpt-5.5-codex" } },
        access: "read-only",
        untrustedInput: true,
        outputSchema: { type: "object", properties: {} },
      });
      const args = jobs[0]!.args;
      expect(args).toEqual(
        expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config", "--ignore-rules"]),
      );
      expect(patches.some((p) => p.detail?.includes("Codex can't confine its file reads"))).toBe(true);
    });

    it("fails with the harness's own name", async () => {
      const { h, task, start } = setup({
        agent: async () => JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } }),
      });
      h.services.settings.update({ modelProfiles: [codexProfile("codex")] });
      h.services.tasks.update(task.id, { labels: ["other"] }, "test");
      await expect(start({ options: { runner: "headless" } })).rejects.toThrow("Codex stopped: rate limited");
    });
  });

  it("says when a T3 run's model has no T3 Code model, so T3's default ran", async () => {
    const { h, task, start, patches } = setup({ t3: T3_UP });
    h.services.settings.update({
      modelProfiles: [
        { id: "fast", name: "Fast", labels: ["quick"], description: null, t3: null, cli: { "claude-code": "haiku" } },
      ],
    });
    h.services.tasks.update(task.id, { labels: ["quick"] }, "test");
    await start({ options: { runner: "t3" } });
    expect(patches).toContainEqual({
      detail: "Model: Fast, from label quick. It has no T3 Code model in Settings → Models. T3 Code's default ran.",
    });
    expect(patches).toContainEqual(
      expect.objectContaining({ model: { provider: "t3-code", model: null, effort: null, source: "label" } }),
    );
  });

  it("passes an automation's model choice to a T3 launch", async () => {
    const { launches, start } = setup({ t3: T3_UP });
    await start({ options: { runner: "t3", modelChoice: { tier: "deep" } } });
    expect(launches[0]).toMatchObject({ work: true, modelChoice: { tier: "deep" } });
  });

  it("passes the task run's own model to a T3 launch, so the task's own doesn't replace it", async () => {
    const { h, task, launches, start } = setup({ t3: T3_UP });
    h.services.settings.update({ operationModels: { taskRun: { tier: "standard" } } });
    h.services.tasks.update(task.id, { suggestedModel: { tier: "deep" } }, "test");
    await start({ options: { runner: "t3" } });
    expect(launches[0]).toMatchObject({ modelChoice: { tier: "standard" } });
    // With nothing chosen and no tier, T3's default runs.
    const bare = setup({ t3: T3_UP });
    await bare.start({ options: { runner: "t3" } });
    expect(bare.launches[0]).toMatchObject({ defaultModel: true });
    expect(bare.launches[0]).not.toHaveProperty("modelChoice");
  });

  describe("a model picked for a CLI, with T3 Code up", () => {
    const HAIKU = { provider: "claude-code" as const, model: "haiku" };
    const WHY = "Ran headless, not in T3 Code: its model, haiku, is set to run on Claude Code.";

    it("runs headless on that CLI when Settings picks it, even with T3 Code only, and says why", async () => {
      const { h, jobs, launches, start, patches } = setup({ t3: T3_UP });
      h.services.settings.update({ operationModels: { taskRun: HAIKU } });
      expect((await start({ options: { runner: "t3" } })).runner).toBe("headless");
      expect(launches).toEqual([]);
      expect(jobs[0]!.args.join(" ")).toContain("--model haiku");
      const details = patches.flatMap((p) => (p.detail ? [p.detail] : []));
      expect(details.at(-1)).toBe(`${WHY}\nModel: haiku on Claude Code`);
      expect(details.every((d) => d.startsWith(WHY))).toBe(true);
    });

    it("runs headless on the model an agent set on the task", async () => {
      const { h, task, jobs, launches, start } = setup({ t3: T3_UP });
      h.services.tasks.update(task.id, { operationModels: { taskRun: { model: HAIKU } } }, "test");
      expect((await start({ options: { runner: "auto" } })).runner).toBe("headless");
      expect(launches).toEqual([]);
      expect(jobs[0]!.args.join(" ")).toContain("--model haiku");
    });

    it("fails with the CLI's reason when it isn't signed in, and starts nothing in T3 Code", async () => {
      const { launches, start, patches } = setup({
        t3: T3_UP,
        agent: () => Promise.reject(new Error("Invalid API key · Please run /login")),
      });
      await expect(start({ options: { runner: "t3", modelChoice: HAIKU } })).rejects.toThrow("Please run /login");
      expect(launches).toEqual([]);
      expect(patches.flatMap((p) => p.detail ?? []).at(-1)).toContain(WHY);
    });

    it("still nudges the task's running thread", async () => {
      const { h, task, jobs, sent, start, patches } = setup({ t3: T3_UP });
      h.services.links.add(task.id, { t3Thread: { environmentId: "env-1", threadId: "thread-1" } }, "x");
      expect((await start({ kind: "nudge", options: { runner: "auto", modelChoice: HAIKU } })).runner).toBe("t3");
      expect(sent).toHaveLength(1);
      expect(jobs).toEqual([]);
      expect(patches.flatMap((p) => p.detail ?? [])).toEqual([]);
    });
  });

  describe("the task's own pick for the run", () => {
    const NEON = {
      selection: { instanceId: "antigravity", model: "gemini-4-neon", options: [{ id: "reasoning", value: "high" }] },
      label: "Neon · High",
    };
    const pick = (h: ReturnType<typeof setup>["h"], taskId: string, models: TaskOperationModels) =>
      h.services.tasks.update(taskId, { operationModels: models }, "test");

    it("starts a T3 thread on a T3 Code model picked on the task, whatever the automation's runner", async () => {
      const { h, task, jobs, launches, start, patches } = setup({ t3: T3_UP });
      pick(h, task.id, { taskRun: { t3: NEON } });
      const out = await start({ options: { runner: "headless", modelChoice: { tier: "deep" } } });
      expect(jobs).toEqual([]);
      expect(out.runner).toBe("t3");
      expect(launches[0]).toMatchObject({ work: true, modelSelection: NEON.selection });
      expect(launches[0]).not.toHaveProperty("modelChoice");
      expect(launches[0]).not.toHaveProperty("defaultModel");
      expect(patches).toContainEqual({ detail: "Model: Neon · High in T3 Code, set on the task." });
      expect(patches).toContainEqual(
        expect.objectContaining({
          model: { provider: "t3-code", model: "gemini-4-neon", effort: null, source: "task" },
        }),
      );
    });

    it("runs a CLI pick where its Runs says, on its model, over the automation's runner", async () => {
      // A pick a migrated board still has set to run in a terminal runs headless: Sail opens no terminal.
      const terminal = setup({ t3: T3_UP });
      pick(terminal.h, terminal.task.id, {
        taskRun: { model: { provider: "claude-code", model: "opus", effort: "high" }, runs: "terminal" },
      });
      expect((await terminal.start({ options: { runner: "t3" } })).runner).toBe("headless");
      expect(terminal.launches).toEqual([]);
      expect(terminal.jobs[0]!.args.join(" ")).toContain("--model opus");

      const headless = setup({ t3: T3_UP });
      pick(headless.h, headless.task.id, { taskRun: { model: { tier: "deep" }, runs: "headless" } });
      expect((await headless.start({ options: { runner: "t3" } })).runner).toBe("headless");
      expect(headless.launches).toEqual([]);
    });

    it("keeps the automation's runner for a pick with no Runs, and for another operation's pick", async () => {
      const { h, task, launches, start } = setup({ t3: T3_UP });
      pick(h, task.id, { taskRun: { model: { tier: "deep" } }, prFix: { t3: NEON } });
      await start({ options: { runner: "t3" } });
      expect(launches[0]).toMatchObject({ modelChoice: { tier: "deep" } });
      const other = setup();
      pick(other.h, other.task.id, { prFix: { model: { tier: "deep" }, runs: "terminal" } });
      expect((await other.start({ options: { runner: "headless" } })).runner).toBe("headless");
    });

    it("runs on the automation's model what only a headless run can do, even with a CLI pick", async () => {
      const { h, task, jobs, start, patches } = setup();
      pick(h, task.id, { taskRun: { model: { provider: "codex", model: "gpt-5.5" }, runs: "headless" } });
      await start({ options: { runner: "headless" }, access: "read-only" });
      expect(jobs).toHaveLength(1);
      expect(patches).toContainEqual(
        expect.objectContaining({ model: expect.objectContaining({ provider: "claude-code" }) }),
      );
      expect(patches).not.toContainEqual(
        expect.objectContaining({ model: expect.objectContaining({ provider: "codex" }) }),
      );
    });

    it("keeps a runner that was decided where the run was routed, over a T3 Code pick", async () => {
      // A machine's runnerWork sent it headless because its T3 Code can't take it.
      const { h, task, launches, jobs, start } = setup({ t3: T3_UP });
      pick(h, task.id, { taskRun: { t3: NEON } });
      const out = await start({ options: { runner: "headless" }, runnerDecided: true });
      expect(launches).toEqual([]);
      expect(jobs).toHaveLength(1);
      expect(out.runner).toBe("headless");
    });

    it("runs headless what only a headless run can do, on the automation's model, even with a T3 Code pick", async () => {
      const { h, task, launches, jobs, start } = setup({ t3: T3_UP });
      pick(h, task.id, { taskRun: { t3: NEON } });
      const out = await start({ options: { runner: "auto" }, access: "read-only" });
      expect(launches).toEqual([]);
      expect(jobs).toHaveLength(1);
      expect(out.runner).toBe("headless");
    });
  });

  describe("runner choice", () => {
    it("Auto starts a T3 thread when T3 is connected, with a stable command id and lowered access", async () => {
      const { run, jobs, launches, start, patches } = setup({ t3: T3_UP });
      const out = await start({
        label: "Start planned",
        options: { runner: "auto", t3Access: "auto-accept-edits" },
      });
      expect(jobs).toHaveLength(0);
      expect(out.runner).toBe("t3");
      expect(out.threadUrl).toMatch(/thread-9/);
      expect(patches).toEqual([{ runner: "t3", threadUrl: out.threadUrl, model: T3_DEFAULT_RUN }]);
      expect(launches[0]).toMatchObject({
        commandId: `sail-${run.id}`,
        work: true,
        maxRuntimeMode: "auto-accept-edits",
        title: "#1 Add exports · Sail: Start planned",
      });
      expect(launches[0]!.prompt).toContain("Do the task");
      expect(launches[0]).not.toHaveProperty("baseRef");
    });

    it("starts T3 from a PR branch on origin and tells the agent where to push", async () => {
      const { launches, start } = setup({ t3: T3_UP });
      await start({ options: { runner: "t3" }, workspace: { branch: "feature" } });
      expect(launches[0]).toMatchObject({ baseRef: "feature", startFromOrigin: true });
      expect(launches[0]).not.toHaveProperty("maxRuntimeMode");
      expect(launches[0]!.prompt).toContain("git push origin HEAD:feature");
      expect(launches[0]!.prompt).toContain("never push to `main` and never");
      await expect(
        setup({ t3: T3_UP }).start({ options: { runner: "t3" }, workspace: { branch: "main" } }),
      ).rejects.toThrow("default branch");
    });

    it("starts T3 from origin's copy of an epic's branch and says to open the PR against it", async () => {
      const { launches, start } = setup({ t3: T3_UP });
      await start({ options: { runner: "t3" }, workspace: { prBase: "epic/4-checkout" } });
      expect(launches[0]).toMatchObject({ baseRef: "epic/4-checkout", startFromOrigin: true });
      expect(launches[0]!.prompt).toContain("Your worktree starts from `epic/4-checkout`.");
      expect(launches[0]!.prompt).toContain("gh pr create --base epic/4-checkout");
      expect(launches[0]!.prompt).toContain("never merge a pull request");
    });

    it("names the task's target branch, which may be the default branch by name", async () => {
      const { h, task, launches, start } = setup({ t3: T3_UP });
      h.services.tasks.update(task.id, { targetBranch: "develop" }, "user");
      await start({ options: { runner: "t3" }, workspace: { prBase: "develop" } });
      expect(launches[0]).toMatchObject({ baseRef: "develop", startFromOrigin: true });
      expect(launches[0]!.prompt).toContain("against `develop`, the task's target branch");
      expect(launches[0]!.prompt).toContain("never push to `main` or `develop`");
      expect(launches[0]!.prompt).not.toContain("Sail merges it");

      h.services.tasks.update(task.id, { targetBranch: "main" }, "user");
      await start({ options: { runner: "t3" }, workspace: { prBase: "main" } });
      expect(launches[1]).toMatchObject({ baseRef: "main", startFromOrigin: true });
      expect(launches[1]!.prompt).toContain("never push to `main` and never merge");
    });

    it("tells a run on a pull request's own branch to keep off the branch it goes into", async () => {
      const { h, task, launches, start } = setup({ t3: T3_UP });
      h.services.tasks.update(task.id, { targetBranch: "develop" }, "user");
      await start({ options: { runner: "t3" }, workspace: { branch: "feature" } });
      expect(launches[0]).toMatchObject({ baseRef: "feature" });
      expect(launches[0]!.prompt).toContain("never push to `main` or `develop`");
      expect(launches[0]!.prompt).not.toContain("gh pr create");
    });

    it("starts T3 from origin's copy of every base for a run on a machine (fromOrigin)", async () => {
      const { launches, start } = setup({ t3: T3_UP });
      // No base named: the default branch, from origin.
      await start({ options: { runner: "t3" }, workspace: { fromOrigin: true } });
      expect(launches[0]).toMatchObject({ startFromOrigin: true });
      expect(launches[0]).not.toHaveProperty("baseRef");
      await start({ options: { runner: "t3" }, workspace: { baseRef: "feature", fromOrigin: true } });
      expect(launches[1]).toMatchObject({ baseRef: "feature", startFromOrigin: true });
      // On a board, a base the automation named is taken as it is here, and none is T3's own choice.
      await start({ options: { runner: "t3" }, workspace: { baseRef: "feature" } });
      expect(launches[2]).not.toHaveProperty("startFromOrigin");
      await start({ options: { runner: "t3" } });
      expect(launches[3]).not.toHaveProperty("startFromOrigin");
    });

    it("Auto runs headless when T3 isn't connected; T3 only fails; Headless only skips T3", async () => {
      const auto = setup({ t3: T3_DOWN });
      expect((await auto.start({ options: { runner: "auto" } })).runner).toBe("headless");

      const t3Only = setup({ t3: T3_DOWN });
      await expect(t3Only.start({ options: { runner: "t3" } })).rejects.toThrow("T3 Code isn't connected");
      expect(t3Only.jobs).toHaveLength(0);

      const headless = setup({ t3: T3_UP });
      expect((await headless.start({ options: { runner: "headless" } })).runner).toBe("headless");
      expect(headless.launches).toHaveLength(0);
    });

    it("refuses a project with no folder: no worktree to make, no T3 thread to start", async () => {
      const t3 = setup({ t3: T3_UP });
      t3.h.services.projects.update(t3.project.id, { workspaceRoot: null });
      await expect(t3.start({ options: { runner: "t3" } })).rejects.toThrow(
        "neither a workspace folder nor a T3 project",
      );
      expect(t3.launches).toHaveLength(0);

      // A T3 project is enough for a thread (T3 makes the worktree), though a headless run still needs the folder.
      const bound = setup({ t3: T3_UP });
      bound.h.db
        .prepare(
          "UPDATE projects SET workspace_root = NULL, workspace_key = NULL, t3_project_id = 't3-p1' WHERE id = ?",
        )
        .run(bound.project.id);
      expect((await bound.start({ options: { runner: "t3" } })).runner).toBe("t3");
      expect(bound.launches).toHaveLength(1);

      const headless = setup({ t3: T3_DOWN });
      headless.h.services.projects.update(headless.project.id, { workspaceRoot: null });
      await expect(headless.start({ options: { runner: "headless" } })).rejects.toThrow("has no workspace folder");
      expect(headless.jobs).toHaveLength(0);
    });

    it("looks at T3 again before choosing, so a stale status doesn't send a run headless or refuse it", async () => {
      const auto = setup({ t3: T3_DOWN, t3AfterLook: T3_UP });
      expect((await auto.start({ options: { runner: "auto" } })).runner).toBe("t3");
      expect(auto.looks).toHaveLength(1);
      const t3Only = setup({ t3: T3_DOWN, t3AfterLook: T3_UP });
      expect((await t3Only.start({ options: { runner: "t3" } })).runner).toBe("t3");
      const ready = setup({ t3: T3_UP });
      await ready.start({ options: { runner: "auto" } });
      expect(ready.looks).toHaveLength(0);
    });

    describe("while T3 can't be reached", () => {
      it("retries the launch, with the same command id, and fails nothing", async () => {
        const { launches, start } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          launchFailures: [t3Unavailable("T3 Code is not running"), t3Unavailable("T3 Code is not running")],
        });
        const out = await start({ options: { runner: "t3" } });
        expect(out.runner).toBe("t3");
        expect(launches).toHaveLength(3);
        expect(new Set(launches.map((l) => l.commandId)).size).toBe(1);
      });

      it("T3 only waits for T3 to show up", async () => {
        let calls = 0;
        const { t3, start, launches } = setup({ t3: T3_DOWN, holdMs: 10_000 });
        t3.test = async () => (++calls < 3 ? T3_DOWN : T3_UP);
        expect((await start({ options: { runner: "t3" } })).runner).toBe("t3");
        expect(calls).toBe(3);
        expect(launches).toHaveLength(1);
      });

      it("gives up with T3's own message once the hold is over", async () => {
        const { start, launches } = setup({
          t3: T3_UP,
          holdMs: 20,
          launchFailures: Array.from({ length: 50 }, () => t3Unavailable("T3 Code is not running")),
        });
        await expect(start({ options: { runner: "t3" } })).rejects.toThrow("T3 Code is not running");
        expect(launches.length).toBeGreaterThan(1);
        expect(launches.length).toBeLessThan(50);
      });

      it("waits for T3 before a nudge too, with the same command id", async () => {
        const { h, task, run, sent, start } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          nudgeFailures: [t3Unavailable("T3 Code is not running")],
        });
        h.services.links.add(task.id, { t3Thread: { environmentId: "env-1", threadId: "thread-1" } }, "x");
        await start({ kind: "nudge", prompt: "Continue" });
        expect(sent).toEqual([
          { text: "Continue", commandId: `sail-${run.id}` },
          { text: "Continue", commandId: `sail-${run.id}` },
        ]);
      });

      it("stops waiting, without another launch, once the request is no longer wanted", async () => {
        const { start, launches } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          launchFailures: [t3Unavailable("T3 Code is not running"), t3Unavailable("T3 Code is not running")],
        });
        // Asked after each wait: wanted the first time, not the second.
        let asks = 0;
        await expect(start({ options: { runner: "t3" }, stillWanted: () => ++asks < 2 })).rejects.toBeInstanceOf(
          RunAbandonedError,
        );
        expect(launches).toHaveLength(2);
      });

      it("asks before the launch, after T3's waits, and launches nothing it refuses", async () => {
        const { start, launches } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          launchFailures: [t3Unavailable("T3 Code is not running")],
        });
        const asked: number[] = [];
        const refused = new RunAbandonedError("its T3 Code thread may still be at work");
        const beforeLaunch = async () => {
          asked.push(launches.length);
          // The first launch went (and T3 wasn't there); the one after the wait is refused.
          if (asked.length > 1) throw refused;
        };
        await expect(start({ options: { runner: "t3" }, beforeLaunch })).rejects.toBe(refused);
        expect(asked).toEqual([0, 1]);
        expect(launches).toHaveLength(1);
      });

      it("doesn't ask again on a retry after its thread is up: the thread is its own, not another agent", async () => {
        const failedRun = {
          runStatus: "failed",
          worktreePath: null,
          latestRunId: "run-7",
          lastError: FETCH_FAILED,
        };
        const { h, task, start } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          workspaces: [failedRun, failedRun, failedRun, { runStatus: "preparing", worktreePath: null }, {}],
          retryFailures: [t3Unavailable("T3 Code is not running")],
        });
        const threads = () => h.services.tasks.summary(task.id).links.filter((l) => l.kind === "t3_thread").length;
        const asked: number[] = [];
        // Cortex would see the thread this run launched as linked to the task, and refuse.
        const beforeLaunch = async () => {
          asked.push(threads());
          if (threads() > 0) throw new RunAbandonedError("its T3 Code thread may still be at work");
        };
        expect((await start({ options: { runner: "t3" }, beforeLaunch })).runner).toBe("t3");
        // Before T3 loads what the launch needs, and as its last word; not on the retry.
        expect(asked).toEqual([0, 0]);
      });

      it("asks again as T3's launch call's last word, and launches nothing it refuses", async () => {
        const { h, task, start, launches } = setup({ t3: T3_UP });
        const threads = () => h.services.tasks.summary(task.id).links.filter((l) => l.kind === "t3_thread");
        const refused = new RunAbandonedError("its T3 Code thread may still be at work");
        let asks = 0;
        // An older thread went back to work while T3 Code listed the project's branches.
        const beforeLaunch = async () => {
          if (++asks > 1) throw refused;
        };
        await expect(start({ options: { runner: "t3" }, beforeLaunch })).rejects.toBe(refused);
        expect(asks).toBe(2);
        expect(launches).toHaveLength(1);
        expect(threads()).toEqual([]);
      });

      it("asks nothing again for a launch re-sent after its thread is up, only the lease for a preparation retry", async () => {
        const failedRun = { runStatus: "failed", worktreePath: null, latestRunId: "run-7", lastError: FETCH_FAILED };
        const { start } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          workspaces: [failedRun, failedRun, failedRun, { runStatus: "preparing", worktreePath: null }, {}],
          retryFailures: [t3Unavailable("T3 Code is not running")],
        });
        // On a board starting its own, the rule sees the run's own thread, linked by now, as another agent at work.
        // The retry re-sends the launch, which starts nothing new.
        const asked: string[] = [];
        const done = await start({
          options: { runner: "t3" },
          stillWanted: () => false,
          stillAllowed: async () => void asked.push("lease"),
          beforeLaunch: async () => void asked.push("rule"),
        });
        expect(done.runner).toBe("t3");
        // The first try only, before the launch and as its last word; then only each preparation retry, a start of its
        // own, asks the lease (the first of them was lost as T3 Code went away), never the re-sent launch.
        expect(asked).toEqual(["lease", "rule", "lease", "rule", "lease", "lease"]);
      });

      it("asks again before re-sending a launch whose answer was lost, and says so when it is refused", async () => {
        const warnings: string[] = [];
        const { t3, start, run } = setup({ t3: T3_UP, holdMs: 10_000, warnings });
        let calls = 0;
        // The first call passes its last word and goes, then T3 Code drops it before answering.
        t3.launchTaskThread = async (_taskId, input) => {
          calls++;
          await input.beforeLaunch?.();
          throw t3Unavailable("T3 Code unreachable: the connection closed");
        };
        let leased = 0;
        const refused = new RunAbandonedError("it needs approval", { giveBack: true });
        const stillAllowed = async () => {
          if (++leased > 2) throw refused;
        };
        await expect(start({ options: { runner: "t3" }, stillAllowed })).rejects.toBe(refused);
        // Before T3 loads what the launch needs and as its last word; then the retry's first ask is refused.
        expect([calls, leased]).toEqual([1, 3]);
        expect(warnings.join("\n")).toContain(`launch ${runCommandId(run.id)}, whose answer was lost`);
        // The run's own summary says so too, where the user sees the stopped run.
        expect(refused.message).toContain(`launch ${runCommandId(run.id)}, whose answer was lost`);
        // A thread nothing links may be at work, so the entry isn't given back, here or by way of a machine's job.
        expect(refused.mayHaveLaunched).toBe(true);
        expect(jobError(refused)).not.toHaveProperty("liveAgent");
      });

      it("names the lost launch's command however the run ends after it, not only on a refusal", async () => {
        const warnings: string[] = [];
        const { t3, start, run } = setup({ t3: T3_UP, holdMs: 10_000, warnings });
        t3.launchTaskThread = async (_taskId, input) => {
          await input.beforeLaunch?.();
          throw t3Unavailable("T3 Code unreachable: the connection closed");
        };
        // The board moved on while T3 Code was away: Sail no longer wants the run, and the lease never refused.
        await expect(
          start({ options: { runner: "t3" }, stillAllowed: async () => {}, stillWanted: () => false }),
        ).rejects.toThrow(
          `it changed while waiting for T3 Code (a T3 Code thread may have started from launch ${runCommandId(run.id)}, whose answer was lost)`,
        );
        expect(warnings.join("\n")).toContain(`launch ${runCommandId(run.id)}, whose answer was lost`);
      });

      it("names no lost launch when T3 Code answered the launch with an error", async () => {
        const warnings: string[] = [];
        const { t3, start } = setup({ t3: T3_UP, holdMs: 10_000, warnings });
        t3.launchTaskThread = async (_taskId, input) => {
          await input.beforeLaunch?.();
          throw new Error("T3 Code refused the launch: no such model");
        };
        await expect(start({ options: { runner: "t3" }, stillAllowed: async () => {} })).rejects.toThrow(
          /^T3 Code refused the launch: no such model$/,
        );
        expect(warnings.join("\n")).not.toContain("whose answer was lost");
      });

      it("shares one wait between looking for T3 and launching", async () => {
        const failures = Array.from({ length: 100 }, () => t3Unavailable("T3 Code is not running"));
        const { t3, start, launches } = setup({ t3: T3_DOWN, holdMs: 60, launchFailures: failures });
        let calls = 0;
        // T3 shows up after most of the wait is gone, then drops again.
        t3.test = async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return ++calls < 2 ? T3_DOWN : T3_UP;
        };
        await expect(start({ options: { runner: "t3" } })).rejects.toThrow("T3 Code is not running");
        // Separate holds would each get the full 60 ms, about a dozen launches at one per 5 ms.
        expect(launches.length).toBeLessThan(8);
      });

      it("fails at once on a real launch error", async () => {
        const { start, launches } = setup({
          t3: T3_UP,
          holdMs: 10_000,
          launchFailures: [new Error("No model is ready in T3 Code")],
        });
        await expect(start({ options: { runner: "t3" } })).rejects.toThrow("No model is ready");
        expect(launches).toHaveLength(1);
      });

      it("T3 only goes on to the launch when T3 is detected but its shell isn't answering, and waits there", async () => {
        const { start, launches } = setup({
          t3: { ...T3_UP, liveStatus: "error", error: "T3 Code unreachable: ECONNREFUSED" },
          holdMs: 10_000,
          launchFailures: [t3Unavailable("T3 Code unreachable: ECONNREFUSED")],
        });
        expect((await start({ options: { runner: "t3" } })).runner).toBe("t3");
        expect(launches).toHaveLength(2);
        // A refusal (say, an expired token) still fails the run at once.
        const refused = setup({
          t3: { ...T3_UP, liveStatus: "error", error: "Token expired or revoked" },
          holdMs: 10_000,
          launchFailures: [new Error("Token expired or revoked")],
        });
        await expect(refused.start({ options: { runner: "t3" } })).rejects.toThrow("Token expired");
        expect(refused.launches).toHaveLength(1);
      });

      it("fails at once when T3 is there but has no working token", async () => {
        const { start } = setup({ t3: { ...T3_UP, liveStatus: "off" }, holdMs: 10_000 });
        await expect(start({ options: { runner: "t3" } })).rejects.toThrow("T3 Code isn't connected");
      });
    });

    describe("T3 workspace preparation", () => {
      it("launches one thread at a time per repository, each once T3 has prepared the one before", async () => {
        const { h, project, run, runner, t3 } = setup({ t3: T3_UP });
        // Threads stay "preparing" until the test lets them through.
        const ready = new Set<string>();
        const launched: string[] = [];
        t3.launchTaskThread = async (taskId) => {
          const threadId = `thread-${launched.length + 1}`;
          launched.push(threadId);
          const link = h.services.links.add(taskId, { t3Thread: { environmentId: "env-1", threadId } }, "x");
          return {
            link,
            modelSelection: { instanceId: "claude", model: "m", options: [] },
            runtimeMode: "full-access",
            workspace: { mode: "current" },
            suggestionUnavailable: null,
          };
        };
        t3.threadWorkspace = async (link) => ({
          ...WORKSPACE,
          runStatus: ready.has(link.ref.threadId) ? "running" : "preparing",
        });
        const tasks = ["a", "b", "c"].map((title) => h.services.tasks.create({ projectId: project.id, title, plan }));
        const outs = Promise.all(
          tasks.map((task) =>
            runner.start({
              run: { ...run, id: randomUUID(), taskId: task.id },
              prompt: "Do it",
              operation: "taskRun",
              options: { runner: "t3" },
            }),
          ),
        );
        for (const threadId of ["thread-1", "thread-2", "thread-3"]) {
          await vi.waitFor(() => expect(launched.at(-1)).toBe(threadId), PROCESS_WAIT);
          // Long enough for the others to launch too, were they not waiting their turn.
          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(launched.at(-1)).toBe(threadId);
          ready.add(threadId);
        }
        expect((await outs).map((o) => o.runner)).toEqual(["t3", "t3", "t3"]);
      });

      it("doesn't make another repository's launch wait", async () => {
        const { h, run, runner, t3, start } = setup({ t3: T3_UP });
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let held = true;
        void released.then(() => (held = false));
        t3.threadWorkspace = async (link) =>
          link.ref.threadId === "thread-9" && held ? { ...WORKSPACE, runStatus: "preparing" } : WORKSPACE;
        const first = start({ options: { runner: "t3" } });
        const other = h.services.projects.create({ title: "Other", workspaceRoot: join(repo.worktrees, "other") });
        const task = h.services.tasks.create({ projectId: other.id, title: "Elsewhere", plan });
        const launchOther = t3.launchTaskThread;
        t3.launchTaskThread = async (taskId, input) => {
          const out = await launchOther(taskId, input, "x");
          if (taskId !== task.id) return out;
          const link = h.services.links.add(
            taskId,
            { t3Thread: { environmentId: "env-1", threadId: "thread-x" } },
            "x",
          );
          return { ...out, link };
        };
        // The first launch is in and holding its repository's gate.
        await vi.waitFor(() => expect(h.services.links.listByKind("t3_thread")).toHaveLength(1), PROCESS_WAIT);
        const second = await runner.start({
          run: { ...run, id: randomUUID(), taskId: task.id },
          prompt: "Do it",
          operation: "taskRun",
          options: { runner: "t3" },
        });
        expect(second.threadUrl).toMatch(/thread-x/);
        release();
        expect((await first).runner).toBe("t3");
      });

      it("lets the gate go once the wait for T3 runs out, and the run carries on", async () => {
        const { start, launches, retries } = setup({
          t3: T3_UP,
          prepareMs: 20,
          workspaces: [{ runStatus: "preparing" }],
        });
        expect((await start({ options: { runner: "t3" } })).runner).toBe("t3");
        expect((await start({ options: { runner: "t3" } })).runner).toBe("t3");
        expect(launches).toHaveLength(2);
        expect(retries).toEqual([]);
      });

      it("prepares a failed workspace again only under the lease, asked as the retry goes", async () => {
        const { start, launches, retries } = setup({
          t3: T3_UP,
          workspaces: [
            { runStatus: "failed", worktreePath: null, latestRunId: "run-7", lastError: FETCH_FAILED },
            { runStatus: "preparing", worktreePath: null },
            {},
          ],
        });
        // The grant ran out (the task moved) while T3 Code prepared the workspace that failed.
        let leased = 0;
        const refused = new RunAbandonedError("its task was taken from engine or stopped after this was sent");
        const stillAllowed = async () => {
          if (++leased > 2) throw refused;
        };
        await expect(start({ options: { runner: "t3" }, stillAllowed })).rejects.toBe(refused);
        // Asked before the launch and as its last word; then as the retry would go, which never went.
        expect([launches.length, leased]).toEqual([1, 3]);
        expect(retries).toEqual([]);
      });

      it("prepares a failed workspace again once, in the same thread", async () => {
        const { run, start, launches, retries, patches } = setup({
          t3: T3_UP,
          workspaces: [
            { runStatus: "preparing", worktreePath: null },
            { runStatus: "failed", worktreePath: null, latestRunId: "run-7", lastError: FETCH_FAILED },
            { runStatus: "preparing", worktreePath: null },
            {},
          ],
        });
        const out = await start({ options: { runner: "t3" } });
        expect(out.threadUrl).toMatch(/thread-9/);
        expect(launches).toHaveLength(1);
        expect(retries).toEqual([{ runId: "run-7", commandId: `sail-${run.id}-retry` }]);
        expect(patches).toEqual([{ runner: "t3", threadUrl: out.threadUrl, model: T3_DEFAULT_RUN }]);
      });

      it("doesn't take the failure it retried, still in T3's shell, for the retry failing", async () => {
        const failedRun = { runStatus: "failed", worktreePath: null, latestRunId: "run-7", lastError: FETCH_FAILED };
        const { start, retries } = setup({
          t3: T3_UP,
          workspaces: [failedRun, failedRun, failedRun, { runStatus: "preparing", worktreePath: null }, {}],
        });
        expect((await start({ options: { runner: "t3" } })).runner).toBe("t3");
        expect(retries).toHaveLength(1);
      });

      it("waits for T3 to make the thread's run before letting the gate go", async () => {
        const { start, retries } = setup({
          t3: T3_UP,
          workspaces: [
            { runStatus: "idle", latestRunId: null, worktreePath: null },
            { runStatus: "failed", worktreePath: null, lastError: FETCH_FAILED },
            {},
          ],
        });
        await start({ options: { runner: "t3" } });
        // The failure was seen, so the run had been waited for rather than passed over as "idle".
        expect(retries).toHaveLength(1);
      });

      it("fails the run when the workspace fails again, keeping the thread on the run", async () => {
        const failedRun = {
          runStatus: "failed",
          worktreePath: null,
          latestRunId: "run-7",
          lastError: FETCH_FAILED,
        };
        const { start, retries, patches } = setup({
          t3: T3_UP,
          workspaces: [
            failedRun,
            { runStatus: "preparing", worktreePath: null },
            { ...failedRun, updatedAt: "2026-10-17T08:01:00.000Z" },
          ],
        });
        await expect(start({ options: { runner: "t3" } })).rejects.toThrow(
          `T3 Code couldn't prepare the thread's workspace: ${FETCH_FAILED}`,
        );
        expect(retries).toHaveLength(1);
        expect(patches[0]).toMatchObject({ runner: "t3" });
      });

      it("fails at once when T3 won't prepare the thread again: it failed for another reason", async () => {
        const { start, retries } = setup({
          t3: T3_UP,
          workspaces: [{ runStatus: "failed", lastError: "Provider crashed" }],
          retryFailure: new Error("Run run-1 has no failed workspace preparation to retry."),
        });
        await expect(start({ options: { runner: "t3" } })).rejects.toThrow(
          "T3 Code couldn't start the thread: Provider crashed",
        );
        expect(retries).toHaveLength(1);
      });
    });

    it("runs read-only, tool and schema requests headless even when T3 is connected", async () => {
      for (const request of [
        { access: "read-only" as const },
        { tools: ["Bash(gh pr review *)"] },
        { outputSchema: { type: "object" } },
      ]) {
        const auto = setup({
          t3: T3_UP,
          agent: async () => result({ structured_output: {}, total_cost_usd: 0 }),
        });
        expect((await auto.start({ options: { runner: "auto" }, ...request })).runner).toBe("headless");
        expect(auto.launches).toHaveLength(0);

        const t3Only = setup({ t3: T3_UP });
        await expect(t3Only.start({ options: { runner: "t3" }, ...request })).rejects.toThrow("needs a headless run");
        expect(t3Only.launches).toHaveLength(0);
      }
    });

    it("asks the lease again as a nudge goes, after T3 Code's connection is open, and sends nothing it refuses", async () => {
      const { h, task, sent, start } = setup({ t3: T3_UP });
      h.services.links.add(task.id, { t3Thread: { environmentId: "env-1", threadId: "thread-1" } }, "x");
      let leased = 0;
      const refused = new RunAbandonedError("its task was taken from engine or stopped after this was sent");
      const stillAllowed = async () => {
        if (++leased > 1) throw refused;
      };
      await expect(start({ kind: "nudge", prompt: "Continue", stillAllowed })).rejects.toBe(refused);
      expect(leased).toBe(2);
      expect(sent).toEqual([]);
    });

    it("nudges the task's latest live thread with a stable command id", async () => {
      const { h, task, run, sent, start } = setup({ t3: T3_UP });
      await expect(start({ kind: "nudge" })).rejects.toThrow("no live T3 Code thread");
      h.services.links.add(task.id, { t3Thread: { environmentId: "env-1", threadId: "thread-1" } }, "x");
      const out = await start({ kind: "nudge", prompt: "Continue" });
      expect(out).toMatchObject({ runner: "t3", result: null });
      expect(out.threadUrl).toMatch(/thread-1/);
      expect(sent).toEqual([{ text: "Continue", commandId: `sail-${run.id}` }]);
    });

    describe("a run with no task", () => {
      it("runs headless in an empty folder of its own that is gone afterwards, with no worktree or link", async () => {
        const { h, task, run, jobs, start, patches, worktrees } = setup({ t3: T3_UP });
        const out = await start({
          run: { ...run, taskId: null },
          access: "none",
          operation: "customDetached",
          options: {},
        });
        expect(out).toEqual({ runner: "headless", sessionId: SESSION, costUsd: 0.75, result: "Done" });
        expect(patches).toEqual([
          {
            runner: "headless",
            sessionId: SESSION,
            model: {
              provider: "claude-code",
              model: null,
              effort: null,
              source: "default",
            },
          },
          {
            detail: "Model: Light tier: the CLI's default model on Claude Code",
          },
          { costUsd: 0.75 },
        ]);
        const job = jobs[0]!;
        // Not under the worktrees folder (the temp folder's own path may say "worktrees").
        expect(relative(worktrees, job.cwd).startsWith("..")).toBe(true);
        expect(existsSync(job.cwd)).toBe(false);
        expect(job.prompt).toBe("Do the task");
        expect(job.args[job.args.indexOf("--name") + 1]).toBe("Sail session");
        expect(job.args).toContain("--strict-mcp-config");
        expect(job.args[job.args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
        expect(h.services.tasks.summary(task.id).links.filter((l) => l.kind === "agent_session")).toEqual([]);
      });

      it("runs a no-tools run on Codex alone, read-only in an empty folder, with the note in the run's detail", async () => {
        const { h, run, jobs, start, patches } = setup({
          t3: T3_UP,
          agent: async () =>
            [
              JSON.stringify({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
              JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "Done" } }),
              JSON.stringify({ type: "turn.completed" }),
            ].join("\n"),
        });
        h.services.settings.update({ providers: [{ id: "codex", enabled: true }] });
        const out = await start({
          run: { ...run, taskId: null },
          access: "none",
          operation: "customDetached",
          options: {},
        });
        expect(out).toMatchObject({ runner: "headless", result: "Done" });
        const job = jobs[0]!;
        expect(job.command).toBe("codex");
        expect(job.cwd).toContain("-no-tools-");
        expect(existsSync(job.cwd)).toBe(false);
        expect(job.args).toEqual(
          expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config", "--ephemeral"]),
        );
        expect(patches.some((p) => p.detail?.includes("Codex can't be started with no tools"))).toBe(true);
      });

      it("with a repo, tells the agent not to push to the default branch and denies it", async () => {
        const { run, jobs, start } = setup({ t3: T3_UP });
        await start({ run: { ...run, taskId: null }, operation: "customDetached", options: {}, repo: repo.checkout });
        const job = jobs[0]!;
        expect(job.prompt).toContain("never push to `main`");
        expect(job.prompt).toContain("empty temporary folder");
        expect(job.args).toContain("Bash(git push * main)");
        expect(job.args[job.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
      });

      it("guards an editing agent's pushes on Codex too, in a repository it cloned itself", async () => {
        const pushes: Record<string, string> = {};
        let guardDir = "";
        const { h, run, jobs, start, patches } = setup({
          t3: T3_UP,
          agent: async (job) => {
            // The agent's git, as the CLI starts it: with the guard in its environment.
            const env = childEnvironment(job.env ?? {});
            const agentGit = (cwd: string, ...args: string[]) =>
              execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
            const push = (cwd: string, ...args: string[]) => {
              try {
                agentGit(cwd, "push", "--quiet", "origin", ...args);
                return "pushed";
              } catch (error) {
                return String((error as { stderr?: unknown }).stderr ?? error);
              }
            };
            agentGit(job.cwd, "clone", "--quiet", repo.origin, "app");
            const app = join(job.cwd, "app");
            agentGit(app, "checkout", "--quiet", "-b", "sail/scheduled");
            writeFileSync(join(app, "one.txt"), "one\n");
            agentGit(app, "add", "one.txt");
            agentGit(app, "commit", "--quiet", "-m", "one");
            pushes.branch = push(app, "sail/scheduled");
            pushes.main = push(app, "HEAD:main");
            pushes.delete = push(app, ":feature");
            agentGit(app, "commit", "--quiet", "--amend", "-m", "rewritten");
            pushes.force = push(app, "--force", "sail/scheduled");
            const params = job.env?.GIT_CONFIG_PARAMETERS ?? "";
            guardDir = /core\.hooksPath=([^']*)/.exec(params)?.[1] ?? "";
            return [
              JSON.stringify({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
              JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "Done" } }),
              JSON.stringify({ type: "turn.completed" }),
            ].join("\n");
          },
        });
        h.services.settings.update({
          modelTiers: {
            light: {
              description: null,
              t3: null,
              cli: { codex: "gpt-5.5-codex" },
              provider: "codex",
            },
          },
        });
        await start({
          run: { ...run, taskId: null },
          operation: "customDetached",
          options: {},
          repo: repo.checkout,
        });
        const job = jobs[0]!;
        expect(job.command).toBe("codex");
        expect(pushes).toEqual({
          branch: "pushed",
          main: expect.stringContaining("default branch (main)"),
          delete: expect.stringContaining("it deletes refs/heads/feature"),
          force: expect.stringContaining("force-push"),
        });
        // The guard lives outside the run's folder, and both are gone afterwards.
        expect(guardDir).toContain(`${BRAND.id}-guard-`);
        expect(guardDir.startsWith(job.cwd.replace(/\\/g, "/"))).toBe(false);
        expect(existsSync(guardDir)).toBe(false);
        expect(existsSync(job.cwd)).toBe(false);
        expect(patches.some((p) => p.detail?.includes("prefers Codex"))).toBe(false);
        expect(patches.some((p) => p.needsAttention)).toBe(false);
      });

      it("fails a run that doesn't match the request shape it names, before the agent starts", async () => {
        const { run, jobs, start } = setup({ t3: T3_UP });
        const detached = { ...run, taskId: null };
        await expect(
          start({ run: detached, operation: "prFix", shape: "prFix", access: "read-only", options: {} }),
        ).rejects.toThrow(
          "This request doesn't match its request shape prFix in REQUEST_SHAPES: it needs nothing, and prFix says edit",
        );
        await expect(
          start({ run: detached, operation: "taskRun", shape: "prFix", access: "edit", options: {} }),
        ).rejects.toThrow("it is a taskRun request, and prFix is prFix's");
        // A newer board's shape, on a machine that hasn't updated.
        await expect(
          start({ run: detached, operation: "prFix", shape: "newShape" as never, access: "edit", options: {} }),
        ).rejects.toThrow(`This version doesn't know the request shape "newShape"; update it`);
        expect(jobs).toEqual([]);
        await start({ run: detached, operation: "prFix", shape: "prFix", access: "edit", options: {} });
        expect(jobs).toHaveLength(1);
      });

      it("gives a read-only or no-tools run with no task no push guard: it can't push", async () => {
        const { run, jobs, start } = setup({ t3: T3_UP });
        await start({ run: { ...run, taskId: null }, access: "none", operation: "customDetached", options: {} });
        await start({ run: { ...run, taskId: null }, access: "read-only", operation: "customDetached", options: {} });
        expect(jobs.map((j) => j.env?.GIT_CONFIG_PARAMETERS)).toEqual([undefined, undefined]);
      });

      it("with a null repo, still tells the agent not to push to the default branch", async () => {
        const { run, jobs, start } = setup({ t3: T3_UP });
        await start({ run: { ...run, taskId: null }, operation: "customDetached", options: {}, repo: null });
        expect(jobs[0]!.prompt).toContain("never push to the default branch");
        expect(jobs[0]!.args.join(" ")).not.toContain("git push * main");
      });

      it("gives a run that reads untrusted text only its run tools, from a config outside its folder, never the board's token", async () => {
        let config: { path: string; text: string } | null = null;
        const { run, jobs, start } = setup({
          t3: T3_UP,
          agent: async (job) => {
            const path = job.args[job.args.indexOf("--mcp-config") + 1]!;
            config = { path, text: readFileSync(path, "utf8") };
            return result({ result: "Done", total_cost_usd: 0.1 });
          },
        });
        await start({
          run: { ...run, taskId: null },
          access: "read-only",
          untrustedInput: true,
          runTools: { board: { tools: ["get_task", "add_note"], projectId: "p1", actor: "orchestrate" } },
          operation: "customDetached",
          options: {},
          repo: null,
        });
        const job = jobs[0]!;
        expect(job.args).toContain("--strict-mcp-config");
        expect(job.args[job.args.indexOf("--setting-sources") + 1]).toBe("user");
        expect(job.args[job.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
        expect(job.args).toContain("Read(./**)");
        expect(job.args).toContain(`mcp__${RUN_SERVER_NAME}`);
        expect(job.args).not.toContain(`mcp__${BRAND.id}`);
        expect(job.args).not.toContain("Read");
        expect(job.args.join(" ")).not.toContain(BOARD_TOKEN);
        expect(config!.path.startsWith(job.cwd)).toBe(false);
        expect(JSON.parse(config!.text)).toEqual({
          mcpServers: {
            [RUN_SERVER_NAME]: {
              type: "http",
              url: "http://127.0.0.1:4317/mcp/run",
              headers: { Authorization: `Bearer ${RUN_TOKEN}` },
            },
          },
        });
        expect(config!.text).not.toContain(BOARD_TOKEN);
        expect(existsSync(config!.path)).toBe(false);
      });

      it("never uses T3 Code or a nudge, and removes its folder when the agent fails", async () => {
        const { run, jobs, launches, start } = setup({
          t3: T3_UP,
          agent: async () => result({ is_error: true, subtype: "error_max_budget_usd", total_cost_usd: 0.5 }),
        });
        const detached = { ...run, taskId: null };
        await expect(start({ run: detached, options: { runner: "t3" } })).rejects.toThrow("can't run in T3 Code");
        await expect(start({ run: detached, kind: "nudge" })).rejects.toThrow("no thread to nudge");
        await expect(start({ run: detached, options: { runner: "auto" } })).rejects.toThrow("Claude Code stopped");
        expect(launches).toHaveLength(0);
        expect(existsSync(jobs[0]!.cwd)).toBe(false);
      });
    });
  });
});
