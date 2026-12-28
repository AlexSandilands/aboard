import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SAIL_START_PLANNED, START_GRANT_MS, START_GRANT_SLACK_MS, type SailRun } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runner, RunPatch } from "../../sail/types.ts";
import { WorktreeHeadError } from "../../sail/types.ts";
import type { AgentJob } from "../../integrations/agents/headlessAgent.ts";
import { defaultRunGit } from "../../integrations/backup/backup.ts";
import { isForRun } from "../../config.ts";
import { createRemoteWork } from "./remoteWork.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";

const REMOTE = "git@github.com:acme/app.git";
const result = (fields: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", ...fields });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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

/** The board's own runner, which a held task's run must never reach. */
const HERE: Runner = { start: () => Promise.reject(new Error("ran on the board")) };

/** A Cortex and its runner with one real repository: the runner's clone of its origin is the project's folder there. */
async function setup(
  opts: {
    agent?: (job: AgentJob) => string | Promise<string>;
    /** Runs before each of the runner's git commands for Sail (its worktrees and their fetch). */
    beforeGit?: (args: readonly string[]) => Promise<void>;
  } = {},
) {
  const repo = createGitFixture();
  cleanups.push(() => repo.cleanup());
  const jobs: AgentJob[] = [];
  const shells: Array<{ command: string; cwd: string }> = [];
  const pair = await createBoardAndRunner({
    clone: (_url, dir) => {
      mkdirSync(dirname(dir), { recursive: true });
      git(repo.root, "clone", "--quiet", repo.origin, dir);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    runner: {
      runAgent: async (job) => {
        jobs.push(job);
        return opts.agent ? opts.agent(job) : result({ result: "Done", total_cost_usd: 0.5 });
      },
      runShell: (request) => {
        shells.push({ command: request.command, cwd: request.cwd });
        return Promise.resolve({ exitCode: 0, output: "ok\n", timedOut: false });
      },
      log: { warn: () => {} },
      ...(opts.beforeGit
        ? {
            sailGit: async (args: string[], cwd: string) => {
              await opts.beforeGit!(args);
              return defaultRunGit(args, cwd);
            },
          }
        : {}),
      // The runner's lease reads the pair's clock, both of them, so a test can move time past a grant.
      runnerHost: { startLease: { now: () => clock.now.getTime(), mono: () => clock.now.getTime() } },
    },
  });
  const { clock } = pair;
  cleanups.push(pair.stop);
  const { board, machine } = pair;
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = asOwner(() =>
    board.services.tasks.create({
      projectId: project.id,
      title: "Ship the thing",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      // Flagged, as a start of it is: the machine asks Cortex before it launches one (startCheck).
      sail: true,
    }),
  );
  // The user chose the project's folder on the machine (ADR 0019): its clone of origin.
  const copied = { id: project.id, title: "App", remote: "github.com/acme/app", remoteUrl: REMOTE };
  await pair.setUpFor(copied);
  await board.integrations.fleet.check(machine.id);
  await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
  // Start planned is on, as for a start of it: the machine's check before the launch asks that too.
  asOwner(() => board.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" }));
  /** The machine's project for the board's: its folder is the machine's own checkout. */
  const there = () => pair.runner.services.workingCopies.projectFor(copied)!;
  const patches: RunPatch[] = [];
  const start = (request: Record<string, unknown> = {}) =>
    board.integrations.remoteWork.runner(HERE).start(
      {
        run: runOf(task.id, project.id),
        prompt: "Do the task",
        operation: "taskRun",
        options: { modelChoice: { provider: "claude-code", model: "haiku" }, timeoutMinutes: 5 },
        ...request,
      },
      (patch) => patches.push(patch),
    );
  return { ...pair, repo, project, task, jobs, shells, patches, start, there };
}

describe("a run for a task a machine holds", () => {
  it(
    "runs on the machine, in a worktree of its clone, and reports back what it recorded",
    async () => {
      const configs: string[] = [];
      const { board, runner, task, jobs, patches, start, there } = await setup({
        agent: ({ args }) => {
          configs.push(readFileSync(args[args.indexOf("--mcp-config") + 1]!, "utf8"));
          return result({ result: "Done", total_cost_usd: 0.5 });
        },
      });
      // A run the board recorded, which the session the machine reports is linked under.
      const recorded = board.services.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: {
          dedupeKey: `start:${task.id}`,
          summary: "Start planned",
          taskId: task.id,
          projectId: task.projectId,
        },
        dryRun: false,
      })!;
      const out = await start({ run: board.services.sail.start(recorded.id), label: "Start planned" });

      expect(out).toMatchObject({ runner: "headless", costUsd: 0.5, result: "Done" });
      const session = out.sessionId;
      expect(session).toMatch(/^[0-9a-f-]{36}$/);
      expect(jobs).toHaveLength(1);
      // At the runner's endpoint as a run's, which isn't offered approve_task.
      const { url } = Object.values(
        (JSON.parse(configs[0]!) as { mcpServers: Record<string, { url: string }> }).mcpServers,
      )[0]!;
      expect(isForRun(url)).toBe(true);
      // In the machine's worktree, under its own data dir, from its clone: nothing of the board's checkout.
      expect(existsSync(jobs[0]!.cwd)).toBe(true);
      expect(jobs[0]!.cwd).toBe(out.worktreePath);
      expect(git(jobs[0]!.cwd, "rev-parse", "HEAD")).toBe(git(jobs[0]!.cwd, "rev-parse", "origin/main"));
      expect(patches.some((p) => p.sessionId === session)).toBe(true);
      expect(patches.some((p) => p.worktreePath === out.worktreePath)).toBe(true);
      // The folder it ran in is the machine's checkout, which the machine says itself: Cortex has no folder.
      const checkout = there().workspaceRoot;
      expect(checkout).toBeTruthy();
      expect(board.services.projects.get(task.projectId).workspaceRoot).toBeNull();
      expect(patches.findLast((p) => "checkoutPath" in p)?.checkoutPath).toBe(checkout);
      // The machine kept the run as its own while it went, and ended it quietly.
      expect(runner.services.sail.status().active).toEqual([]);

      // The session it started is linked here as the job tells it, naming the machine it ran on.
      const link = board.services.tasks.summary(task.id).links.find((l) => l.kind === "agent_session");
      expect(link).toMatchObject({ ref: { sessionId: session, machine: { name: "engine" } } });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "brings back the tokens the run's agent reported, and stores them as the run's usage here",
    async () => {
      const modelUsage = { "claude-haiku-4-5": { inputTokens: 12, outputTokens: 34, cacheReadInputTokens: 56 } };
      const { board, task, start } = await setup({
        agent: () => result({ result: "Done", total_cost_usd: 0.5, modelUsage }),
      });
      const recorded = board.services.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: {
          dedupeKey: `start:${task.id}`,
          summary: "Start planned",
          taskId: task.id,
          projectId: task.projectId,
        },
        dryRun: false,
      })!;
      const out = await start({
        run: board.services.sail.start(recorded.id),
        label: "Start planned",
        options: { modelChoice: { provider: "claude-code", model: "haiku" } },
      });
      // The run records nothing of them itself.
      expect(out).not.toHaveProperty("usage");
      // But the full name of the model it asked for by its short one goes on to a review's label.
      expect(out.usedModel).toBe("claude-haiku-4-5");
      const usage = board.services.usage.taskUsage(task.id);
      expect(usage?.tokens).toMatchObject({ input: 12, output: 34, cacheRead: 56 });
      // Under the session the run linked, until the machine reads its transcript.
      expect(usage?.rows[0]).toMatchObject({ kind: "session", costSource: "reported", costUsd: 0.5 });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "starts from origin's copy of the branch it is given, which is all the machine has",
    async () => {
      const { repo, jobs, start } = await setup();
      // An epic's integration branch, as Start planned names it, and a base the automation chose.
      await start({ workspace: { prBase: "feature" } });
      await start({ workspace: { baseRef: "feature" } });
      const feature = git(repo.checkout, "rev-parse", "origin/feature");
      expect(jobs.map((job) => git(job.cwd, "rev-parse", "HEAD"))).toEqual([feature, feature]);
      expect(jobs[0]!.prompt).toContain("gh pr create --base feature");
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "runs a T3 Code run headless on a machine whose T3 Code isn't running, saying why",
    async () => {
      const { patches, start } = await setup();
      const out = await start({
        prompt: "Fix the PR",
        options: { modelChoice: { tier: "deep" }, runner: "t3" },
        workspace: { branch: "feature" },
      });
      // The automation's T3-only runner doesn't stop it: with no T3 Code there, the machine runs it headless.
      expect(out.runner).toBe("headless");
      // And the note stays on top of what the run itself records as its detail (its model).
      const details = patches.flatMap((p) => (p.detail ? [p.detail] : []));
      expect(details.length).toBeGreaterThan(1);
      expect(details.every((d) => d.startsWith("Ran headless on engine: T3 Code isn't running there."))).toBe(true);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "tells the machine to run a model picked for a CLI headless, and says why itself",
    async () => {
      const { board, jobs, patches, start } = await setup();
      board.services.settings.update({
        operationModels: { taskRun: { provider: "claude-code", model: "haiku" } },
      });
      const out = await start({ options: { runner: "t3" } });
      expect(out.runner).toBe("headless");
      expect(jobs[0]!.args.join(" ")).toContain("--model haiku");
      // Once: the machine was sent a headless run, so it has nothing to add of its T3 Code.
      const details = patches.flatMap((p) => (p.detail ? [p.detail] : []));
      const why = "Ran headless, not in T3 Code: its model, haiku, is set to run on Claude Code.";
      expect(details).toContain(`${why}\nModel: haiku on Claude Code`);
      expect(details.every((d) => d.split("Ran headless").length === 2 && d.startsWith(why))).toBe(true);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "sends a nudge to the machine, never to the board's own runner, which starts afresh there with no thread to nudge",
    async () => {
      const { jobs, patches, start } = await setup();
      // As Fix PRs sends it for a task started in a T3 thread; the board's own runner (HERE) refuses anything.
      const out = await start({ kind: "nudge", prompt: "Fix the PR", workspace: { branch: "feature" } });
      expect(out.runner).toBe("headless");
      expect(jobs).toHaveLength(1);
      const details = patches.flatMap((p) => (p.detail ? [p.detail] : []));
      expect(details[0]).toMatch(/^Started afresh on engine: the task has no T3 Code thread to nudge\./);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "runs a terminal run headless on the machine",
    async () => {
      const { jobs, start } = await setup();
      const out = await start({
        options: { runner: "terminal", modelChoice: { provider: "claude-code", model: "haiku" } },
      });
      expect(out.runner).toBe("headless");
      expect(jobs).toHaveLength(1);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "fails as the agent failed, and keeps the errors an automation branches on",
    async () => {
      const { start } = await setup({ agent: () => Promise.reject(new Error("claude: not logged in")) });
      await expect(start()).rejects.toThrow("claude: not logged in");
      await expect(start({ expectHead: "0000000000000000000000000000000000000000" })).rejects.toBeInstanceOf(
        WorktreeHeadError,
      );
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "leaves a task the board holds itself to the board's runner",
    async () => {
      const { board, project } = await setup();
      const own = board.services.tasks.create({ projectId: project.id, title: "Here" });
      const local: Runner = { start: () => Promise.resolve({ runner: "headless", result: "here" }) };
      const out = await board.integrations.remoteWork
        .runner(local)
        .start({ run: runOf(own.id, project.id), prompt: "p", operation: "taskRun", options: {} });
      expect(out.result).toBe("here");
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "runs a custom automation's command in the machine's checkout",
    async () => {
      const { board, task, shells, there } = await setup();
      const ran = await board.integrations.remoteWork.shell({
        command: "pnpm test",
        cwd: "/the/boards/own/folder",
        taskId: task.id,
        env: { TASK_NUMBER: "1" },
        timeoutMs: 5_000,
      });
      expect(ran).toEqual({ exitCode: 0, output: "ok\n", timedOut: false });
      expect(shells).toEqual([{ command: "pnpm test", cwd: there().workspaceRoot }]);
      // A request with no task, or for a task held here, is the board's own.
      expect(board.integrations.remoteWork.shell({ command: "x", cwd: "/a", env: {}, timeoutMs: 1 })).toBeNull();
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("a run whose start lease runs out while it readies (ADR 0048)", () => {
  it(
    "doesn't start its agent after a real fetch outlasts the grant, and removes the worktree it made",
    async () => {
      let fetching = false;
      let release!: () => void;
      const fetched = new Promise<void>((resolve) => (release = resolve));
      const { board, runner, machine, task, jobs, start, there, link, clock } = await setup({
        beforeGit: async (args) => {
          if (args[0] !== "fetch" || fetching) return;
          fetching = true;
          await fetched;
        },
      });
      const going = start().catch((error: unknown) => error);
      await expect.poll(() => fetching, { timeout: 10_000 }).toBe(true);
      // The fetch hangs while the machine drops off, its grant runs out, and the task is taken back.
      await link(false);
      clock.now = new Date(clock.now.getTime() + START_GRANT_MS + START_GRANT_SLACK_MS);
      board.services.disconnects.disconnected(machine.id);
      await asOwner(() => board.integrations.fleetSync.release(task.id, { force: true }, "user"));
      release();
      // The machine ends the run itself, before its agent: nothing was asked of the provider.
      await expect
        .poll(() => runner.services.sail.adoptedForTask(task.id).map((run) => run.status), { timeout: 10_000 })
        .toEqual(["failed"]);
      expect(runner.services.sail.adoptedForTask(task.id)[0]?.error).toContain("isn't connected to the board");
      expect(jobs).toHaveLength(0);
      // The worktree it made for the run is gone again, with its branch.
      const checkout = there().workspaceRoot!;
      expect(git(checkout, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      expect(git(checkout, "branch", "--list", "sail/*")).toBe("");
      await link(true);
      await going;
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("a run that ends while its epic's branch waits its turn in the repository", () => {
  const BRANCH = "epic/9-checkout";
  /** A start of the task, whose epic's branch isn't on origin, held up behind another one's use of the repository. */
  async function held() {
    const gitRan: string[] = [];
    const h = await setup({ beforeGit: async (args) => void gitRan.push(args[0]!) });
    const { board, runner, project, task, there } = h;
    asOwner(() => {
      const epic = board.services.tasks.createEpic({ projectId: project.id, title: "Checkout" }, [task.id], "user");
      board.services.tasks.setDelivery(epic.id, "integration", BRANCH, "user", { byUser: true });
    });
    const gate = runner.integrations.runnerHost.repoGate;
    const checkout = there().workspaceRoot!;
    let release!: () => void;
    const holding = gate.run(checkout, () => new Promise<void>((resolve) => (release = resolve)));
    const queued = vi.spyOn(gate, "run");
    const going = h.start().catch((error: unknown) => error);
    await expect.poll(() => queued.mock.calls.length, { timeout: 10_000 }).toBe(1);
    gitRan.length = 0;
    /** Lets the queue go on, and resolves once the start's turn in it is over. */
    const goOn = async () => {
      release();
      await holding;
      await gate.run(checkout, () => Promise.resolve());
    };
    return { ...h, gitRan, going, goOn };
  }

  it(
    "makes the branch once its turn comes, when nothing happened to it",
    async () => {
      const { repo, goOn, going, jobs } = await held();
      await goOn();
      expect(git(repo.origin, "rev-parse", BRANCH)).toBe(git(repo.origin, "rev-parse", "main"));
      expect(await going).toMatchObject({ result: "Done" });
      expect(jobs).toHaveLength(1);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "makes none once it was stopped",
    async () => {
      const { board, repo, task, goOn, going, gitRan, jobs } = await held();
      await board.integrations.stopTask(task.id, "the user stopped it");
      await going;
      await goOn();
      expect(gitRan).not.toContain("fetch");
      expect(gitRan).not.toContain("push");
      expect(git(repo.origin, "branch", "--list", "epic/*")).toBe("");
      expect(jobs).toHaveLength(0);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "makes none once its grant ran out on a machine that dropped off, whose task was taken back",
    async () => {
      const { board, runner, repo, machine, task, goOn, going, gitRan, jobs, link, clock } = await held();
      await link(false);
      clock.now = new Date(clock.now.getTime() + START_GRANT_MS + START_GRANT_SLACK_MS);
      board.services.disconnects.disconnected(machine.id);
      await asOwner(() => board.integrations.fleetSync.release(task.id, { force: true }, "user"));
      await goOn();
      expect(gitRan).not.toContain("fetch");
      expect(gitRan).not.toContain("push");
      expect(git(repo.origin, "branch", "--list", "epic/*")).toBe("");
      await expect
        .poll(() => runner.services.sail.adoptedForTask(task.id)[0]?.error, { timeout: 10_000 })
        .toContain("isn't connected to the board");
      expect(jobs).toHaveLength(0);
      await link(true);
      await going;
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("the board's settings sent to a machine", () => {
  type Put = {
    settings: { providers?: unknown };
    revision?: string;
    configuredProviders?: string[];
    cliPaths?: Record<string, string>;
    shareSessions?: boolean;
    passesOnYes?: boolean;
  };
  function work(inUse: string[] = ["claude-code"]) {
    const puts: Put[] = [];
    const machine = { cliPaths: null as Record<string, string> | null, shareSessions: true, passesOnYes: false };
    const remote = createRemoteWork({
      providersInUse: () => inUse as never,
      services: () =>
        ({
          settings: {
            get: () => ({
              autoReview: true,
              reviewSkill: { source: "builtin" },
              providers: [{ id: "claude-code", enabled: true, cliPath: "/board/only/claude" }],
            }),
          },
          fleet: {
            get: () => ({ name: "engine", version: "1.0.0" }),
            cliPaths: () => machine.cliPaths,
            sharesSessions: () => machine.shareSessions,
          },
          machineTrust: { passesOnYes: () => machine.passesOnYes },
        }) as never,
      fleet: {
        request: (_id, _path, init) => {
          puts.push(JSON.parse(init?.body as string) as Put);
          return Promise.resolve(new Response(null, { status: 204 }));
        },
        can: () => true,
      },
      runGit: defaultRunGit,
    });
    return { remote, puts, inUse, machine };
  }

  it("go again to a machine that says it has none, or others, but not on every round", async () => {
    const { remote, puts } = work();
    await remote.syncSettings("m");
    const revision = puts[0]!.revision!;
    expect(revision).toMatch(/^[\w-]{16}$/);
    remote.observeSettings("m", revision);
    await remote.syncSettings("m");
    expect(puts).toHaveLength(1);
    // Its database replaced: it has none.
    remote.observeSettings("m", null);
    await remote.syncSettings("m");
    expect(puts).toHaveLength(2);
    // Sent, so not again before it next says what it has.
    await remote.syncSettings("m");
    expect(puts).toHaveLength(2);
    remote.observeSettings("m", "something-else");
    await remote.syncSettings("m");
    expect(puts).toHaveLength(3);
  });

  it("carry the providers in use beside them, and go again when those change", async () => {
    const { remote, puts, inUse } = work(["claude-code"]);
    remote.observeSettings("m", undefined);
    await remote.syncSettings("m");
    expect(puts[0]!.configuredProviders).toEqual(["claude-code"]);
    // Not part of the settings' revision: the machine reports that, and it is the same.
    const revision = puts[0]!.revision;
    inUse.push("codex");
    await remote.syncSettings("m");
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({ revision, configuredProviders: ["claude-code", "codex"] });
  });

  it("carry the CLI paths set for that machine, never the board's own, and go again when they change", async () => {
    const { remote, puts, machine } = work();
    remote.observeSettings("m", undefined);
    await remote.syncSettings("m");
    expect(puts[0]!.settings.providers).toEqual([{ id: "claude-code", enabled: true }]);
    // None set from the board: the machine keeps its own.
    expect(puts[0]!.cliPaths).toBeUndefined();
    machine.cliPaths = { "claude-code": "/opt/claude" };
    await remote.syncSettings("m");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.cliPaths).toEqual({ "claude-code": "/opt/claude" });
  });

  it("carry whether the machine shares its session history, and go again when that changes", async () => {
    const { remote, puts, machine } = work();
    remote.observeSettings("m", undefined);
    await remote.syncSettings("m");
    expect(puts[0]!.shareSessions).toBe(true);
    machine.shareSessions = false;
    await remote.syncSettings("m");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.shareSessions).toBe(false);
  });

  it("carry whether its agents may pass on the owner's yes, and go again when that changes", async () => {
    const { remote, puts, machine } = work();
    remote.observeSettings("m", undefined);
    await remote.syncSettings("m");
    expect(puts[0]!.passesOnYes).toBe(false);
    machine.passesOnYes = true;
    await remote.syncSettings("m");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.passesOnYes).toBe(true);
  });

  it("go to an older machine, which says nothing of them, only when they changed", async () => {
    const { remote, puts } = work();
    remote.observeSettings("m", undefined);
    await remote.syncSettings("m");
    await remote.syncSettings("m");
    expect(puts).toHaveLength(1);
  });
});
