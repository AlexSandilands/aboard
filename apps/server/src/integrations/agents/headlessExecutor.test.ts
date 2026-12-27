import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  BRAND,
  HEADLESS_CAPABILITIES,
  PR_REVIEW_OUTPUT_SCHEMA,
  type AgentHarness,
  type AskSettingsResult,
  type SailRun,
  type ChecklistProposal,
} from "@repo/contracts";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSailRunner } from "../../sail/actions.ts";
import { createRunTokens, RUN_SERVER_NAME, RUN_TOKEN_ENV, type RunToolScope } from "../../mcp/runTokens.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { createTestHarness } from "../../test/harness.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { z } from "zod";
import {
  agentArgs,
  BOARD_TOKEN_ENV,
  boardMcpConfig,
  claudeDriver,
  type AgentArgsInput,
  type AgentOutcome,
  type DriverRunJob,
  type HeadlessDriver,
} from "./headlessAgent.ts";
import { projectChecklistOperation } from "../../fleet/runner/checklistOperation.ts";
import { codexDriver } from "./headlessDrivers.ts";
import { createHeadlessExecutor } from "./headlessExecutor.ts";
import { runImportAgent, type ImportRun } from "./headlessImport.ts";
import { createHeadlessReviewer } from "./headlessReview.ts";
import { runStructured } from "./structuredRun.ts";

const SESSION_ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const PR_SCOPE: RunToolScope = { pr: { host: "github.com", repo: "acme/app", number: 7 } };

const neverSpawn = () => Promise.reject(new Error("argv process runner must not be called for a run() driver"));

/** Builds a driver that implements `run(job)` itself, with no `args` or `parse`. */
function customDriver(
  harness: AgentHarness,
  run: (job: DriverRunJob) => Promise<AgentOutcome>,
  extra: Partial<HeadlessDriver> = {},
): HeadlessDriver {
  return {
    harness,
    command: `fake-${harness}`,
    label: `Custom ${harness}`,
    capabilities: HEADLESS_CAPABILITIES[harness],
    run,
    ...extra,
  };
}

const okOutcome = (over: Partial<AgentOutcome> = {}): AgentOutcome => ({
  ok: true,
  error: null,
  result: "done",
  output: undefined,
  sessionId: null,
  costUsd: null,
  usage: [],
  ...over,
});

describe("headless executor seam", () => {
  it("delegates to driver.run() with cwd, readDirs, prompt, input, timeout, env, signal and onSessionId", async () => {
    const seen: DriverRunJob[] = [];
    const sessionIds: string[] = [];
    const controller = new AbortController();
    const driver = customDriver(
      "codex",
      async (job) => {
        seen.push(job);
        job.onSessionId?.(SESSION_ID);
        // A second callback or outcome.sessionId must not fire the caller's callback twice.
        job.onSessionId?.("00000000-0000-4000-8000-000000000000");
        return okOutcome({ result: "hello", sessionId: SESSION_ID });
      },
      { capabilities: { ...HEADLESS_CAPABILITIES.codex, presetSessionId: false } },
    );
    const executor = createHeadlessExecutor({ runAgent: neverSpawn });

    const outcome = await executor.run(driver, {
      cli: "/opt/custom",
      cwd: "/work",
      readDirs: ["/shots/a", "/shots/b"],
      prompt: "do the work",
      timeoutMs: 12_345,
      env: { EXTRA_FLAG: "1" },
      signal: controller.signal,
      onSessionId: (id) => sessionIds.push(id),
      input: {
        access: "read-only",
        budgetUsd: 2,
        sessionId: "",
        model: "m1",
        effort: "high",
        defaultBranch: "main",
      },
    });

    expect(outcome).toMatchObject({ ok: true, result: "hello", sessionId: SESSION_ID });
    expect(sessionIds).toEqual([SESSION_ID]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      cli: "/opt/custom",
      cwd: "/work",
      readDirs: ["/shots/a", "/shots/b"],
      prompt: "do the work",
      timeoutMs: 12_345,
      signal: controller.signal,
      env: { EXTRA_FLAG: "1" },
    });
    expect(seen[0]!.runTools).toBeUndefined();
    expect(seen[0]!.input.readDirs).toEqual(["/shots/a", "/shots/b"]);
  });

  it("reports outcome.sessionId via onSessionId when driver.run() didn't stream it earlier", async () => {
    const sessionIds: string[] = [];
    const driver = customDriver("codex", async () => okOutcome({ sessionId: SESSION_ID }), {
      capabilities: { ...HEADLESS_CAPABILITIES.codex, presetSessionId: false },
    });
    const executor = createHeadlessExecutor({ runAgent: neverSpawn });
    await executor.run(driver, {
      cli: null,
      cwd: "/work",
      prompt: "p",
      timeoutMs: 5_000,
      onSessionId: (id) => sessionIds.push(id),
      input: { access: "edit", budgetUsd: 1, sessionId: "", model: null, defaultBranch: "main" },
    });
    expect(sessionIds).toEqual([SESSION_ID]);
  });

  it("passes readDirs to Claude Code's agentArgs as --add-dir when no args override is set", async () => {
    const seenArgs: string[][] = [];
    const executor = createHeadlessExecutor({
      runAgent: async (job) => {
        seenArgs.push(job.args);
        return JSON.stringify({ type: "result", subtype: "success", result: "ok" });
      },
    });
    await executor.run(claudeDriver, {
      cli: null,
      cwd: "/work",
      readDirs: ["/shots/1", "/shots/2"],
      prompt: "review",
      timeoutMs: 5_000,
      input: { access: "read-only", budgetUsd: 1, sessionId: SESSION_ID, model: null, defaultBranch: null },
    });
    expect(seenArgs[0]).toEqual(
      agentArgs({
        access: "read-only",
        budgetUsd: 1,
        sessionId: SESSION_ID,
        model: null,
        defaultBranch: null,
        readDirs: ["/shots/1", "/shots/2"],
      }),
    );
    const idx = seenArgs[0]!.indexOf("--add-dir");
    expect(seenArgs[0]!.slice(idx, idx + 3)).toEqual(["--add-dir", "/shots/1", "/shots/2"]);
  });

  it("mints run tools only when requested, passes url/token/configPath, and revokes on success or failure", async () => {
    const tokens = createRunTokens();
    const mintedIds: Array<{ runId: string; ttlMs: number }> = [];
    const executor = createHeadlessExecutor({
      runAgent: neverSpawn,
      runTools: {
        mint: (runId, scope, ttlMs) => {
          mintedIds.push({ runId, ttlMs });
          const { token, revoke } = tokens.mint(runId, scope, ttlMs);
          return { url: "http://127.0.0.1:4317/mcp/run", token, revoke };
        },
      },
    });

    // No runTools on the job -> nothing minted.
    const plainDriver = customDriver("claude-code", async (job) => {
      expect(job.runTools).toBeUndefined();
      expect(job.env).toEqual({});
      return okOutcome();
    });
    await executor.run(plainDriver, {
      cli: null,
      cwd: "/work",
      prompt: "p",
      timeoutMs: 10_000,
      input: { access: "read-only", budgetUsd: 1, sessionId: SESSION_ID, model: null, defaultBranch: null },
    });
    expect(mintedIds).toHaveLength(0);
    expect(tokens.size()).toBe(0);

    // With runTools on a driver that does not take token via env (Claude Code).
    let configPath = "";
    const toolDriver = customDriver("claude-code", async (job) => {
      expect(job.runTools).toBeDefined();
      configPath = job.runTools!.configPath;
      expect(tokens.resolve(job.runTools!.token)).not.toBeNull();
      expect(existsSync(configPath)).toBe(true);
      const otherAccess = process.platform === "win32" ? 0 : statSync(configPath).mode & 0o077;
      expect(otherAccess).toBe(0);
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      expect(parsed.mcpServers[RUN_SERVER_NAME]).toEqual({
        type: "http",
        url: "http://127.0.0.1:4317/mcp/run",
        headers: { Authorization: `Bearer ${job.runTools!.token}` },
      });
      expect(job.env.MCP_CONNECTION_NONBLOCKING).toBe("false");
      expect(job.env[RUN_TOKEN_ENV]).toBeUndefined();
      return okOutcome();
    });
    await executor.run(toolDriver, {
      cli: null,
      cwd: "/work",
      prompt: "p",
      timeoutMs: 60_000,
      runTools: { runId: "run-1", scope: PR_SCOPE },
      input: {
        access: "read-only",
        untrusted: true,
        budgetUsd: 1,
        sessionId: SESSION_ID,
        model: null,
        defaultBranch: null,
      },
    });
    expect(mintedIds).toEqual([{ runId: "run-1", ttlMs: 60_000 + 5 * 60_000 }]);
    expect(tokens.size()).toBe(0);
    expect(existsSync(dirname(configPath))).toBe(false);

    // On a runTokenFromEnv driver (Codex) that throws (abort / timeout) -> token is still revoked and config deleted.
    let codexConfig = "";
    const failingDriver = customDriver(
      "codex",
      async (job) => {
        codexConfig = job.runTools!.configPath;
        expect(job.env[RUN_TOKEN_ENV]).toBe(job.runTools!.token);
        expect(tokens.resolve(job.runTools!.token)).not.toBeNull();
        throw new Error("timed out");
      },
      { runTokenFromEnv: true },
    );
    await expect(
      executor.run(failingDriver, {
        cli: null,
        cwd: "/work",
        prompt: "p",
        timeoutMs: 5_000,
        runTools: { scope: PR_SCOPE },
        input: { access: "read-only", budgetUsd: 1, sessionId: "", model: null, defaultBranch: null },
      }),
    ).rejects.toThrow("timed out");
    expect(tokens.size()).toBe(0);
    expect(existsSync(dirname(codexConfig))).toBe(false);
  });

  it("refuses runTools when the executor was built without a minter", async () => {
    const executor = createHeadlessExecutor({ runAgent: neverSpawn });
    const driver = customDriver("claude-code", async () => okOutcome());
    await expect(
      executor.run(driver, {
        cli: null,
        cwd: "/work",
        prompt: "p",
        timeoutMs: 5_000,
        runTools: { scope: PR_SCOPE },
        input: { access: "read-only", budgetUsd: 1, sessionId: SESSION_ID, model: null, defaultBranch: null },
      }),
    ).rejects.toThrow("The board's run tools aren't available to the runner");
  });
});

describe("the board's own MCP endpoint", () => {
  const BOARD = { url: "http://127.0.0.1:4399/mcp", token: "board-secret" };
  const base = { budgetUsd: 1, sessionId: SESSION_ID, model: null, defaultBranch: null } as const;
  const runWith = async (
    input: Partial<AgentArgsInput> & Pick<AgentArgsInput, "access">,
    opts: { board?: { url: string; token: string | null } | null; driver?: Partial<HeadlessDriver> } = {},
  ) => {
    const seen: Array<{ input: AgentArgsInput; env: Record<string, string>; config: string | null; mode: number }> = [];
    const board = opts.board === undefined ? BOARD : opts.board;
    const executor = createHeadlessExecutor({
      runAgent: neverSpawn,
      ...(board ? { boardMcp: () => board } : {}),
    });
    const driver = customDriver(
      "claude-code",
      async (job) => {
        const path = job.input.ownMcp?.configPath;
        seen.push({
          input: job.input,
          env: job.env,
          config: path ? readFileSync(path, "utf8") : null,
          mode: path && process.platform !== "win32" ? statSync(path).mode & 0o077 : 0,
        });
        return okOutcome();
      },
      opts.driver,
    );
    await executor.run(driver, {
      cli: null,
      cwd: "/work",
      prompt: "p",
      timeoutMs: 5_000,
      input: { ...base, ...input },
    });
    return seen[0]!;
  };

  it("gives a run that keeps the user's servers this board's endpoint, in a private file removed afterwards", async () => {
    for (const access of ["edit", "read-only"] as const) {
      const { input, config, mode, env } = await runWith({ access });
      expect(input.ownMcp).toEqual({ url: BOARD.url, configPath: expect.any(String), token: true });
      expect(config).toBe(boardMcpConfig(BOARD.url, BOARD.token));
      expect(mode).toBe(0);
      // Claude Code reads the token from the file, so it isn't in every process the agent starts.
      expect(env[BOARD_TOKEN_ENV]).toBeUndefined();
      expect(existsSync(dirname(input.ownMcp!.configPath))).toBe(false);
    }
  });

  it("puts the board's token in the environment only for a CLI that reads it from there", async () => {
    const codex = await runWith({ access: "edit" }, { driver: { runTokenFromEnv: true } });
    expect(codex.env[BOARD_TOKEN_ENV]).toBe(BOARD.token);
    const open = await runWith(
      { access: "edit" },
      { board: { url: BOARD.url, token: null }, driver: { runTokenFromEnv: true } },
    );
    expect(open.input.ownMcp?.token).toBe(false);
    expect(open.env[BOARD_TOKEN_ENV]).toBeUndefined();
  });

  it("gives none to a run held apart from the user's servers, or with no board to give", async () => {
    const held: Array<Partial<AgentArgsInput> & Pick<AgentArgsInput, "access">> = [
      { access: "none" },
      { access: "read-only", isolated: true },
      { access: "read-only", untrusted: true },
    ];
    for (const input of held) expect((await runWith(input)).input.ownMcp).toBeUndefined();
    expect((await runWith({ access: "edit" }, { board: null })).input.ownMcp).toBeUndefined();
  });

  it("switches off the user's other entries for a board, which the driver finds in the user's config", async () => {
    const asked: Array<{ userHome: string; cwd: string; url: string }> = [];
    const executor = createHeadlessExecutor({ runAgent: neverSpawn, boardMcp: () => BOARD, userHome: "/home/u" });
    let seen: AgentArgsInput | null = null;
    const driver = customDriver(
      "claude-code",
      async (job) => {
        seen = job.input;
        return okOutcome();
      },
      {
        otherBoards: async (ctx) => {
          asked.push(ctx);
          return ["aboard-local"];
        },
      },
    );
    await executor.run(driver, {
      cli: null,
      cwd: "/work",
      prompt: "p",
      timeoutMs: 5_000,
      input: { ...base, access: "edit" },
    });
    expect(asked).toEqual([{ userHome: "/home/u", cwd: "/work", url: BOARD.url }]);
    expect(seen!.ownMcp?.hidden).toEqual(["aboard-local"]);
  });

  it("removes its file when the run fails", async () => {
    let path = "";
    const executor = createHeadlessExecutor({ runAgent: neverSpawn, boardMcp: () => BOARD });
    const driver = customDriver("claude-code", async (job) => {
      path = job.input.ownMcp!.configPath;
      expect(existsSync(path)).toBe(true);
      throw new Error("timed out");
    });
    await expect(
      executor.run(driver, {
        cli: null,
        cwd: "/work",
        prompt: "p",
        timeoutMs: 5_000,
        input: { ...base, access: "edit" },
      }),
    ).rejects.toThrow("timed out");
    expect(existsSync(dirname(path))).toBe(false);
  });

  it("refuses a run the driver can't give the board's server, before it starts, and removes the file", async () => {
    let path = "";
    let started = false;
    const executor = createHeadlessExecutor({ runAgent: neverSpawn, boardMcp: () => BOARD, userHome: "/home/u" });
    const driver = customDriver(
      "codex",
      async () => {
        started = true;
        return okOutcome();
      },
      {
        ownMcpRefusal: async ({ input, userHome }) => {
          path = input.ownMcp!.configPath;
          expect(userHome).toBe("/home/u");
          return "set it up by URL";
        },
      },
    );
    await expect(
      executor.run(driver, {
        cli: null,
        cwd: "/work",
        prompt: "p",
        timeoutMs: 5_000,
        input: { ...base, access: "edit" },
      }),
    ).rejects.toThrow("set it up by URL");
    expect(started).toBe(false);
    expect(existsSync(dirname(path))).toBe(false);
  });

  it("hands a conversation driver the board itself, token and all, only for a run that keeps the user's servers", async () => {
    const seen: Array<DriverRunJob["boardMcp"]> = [];
    const conversation: HeadlessDriver = {
      ...claudeDriver,
      run: async (job) => {
        seen.push(job.boardMcp);
        return { ok: true, error: null, result: "ok", output: undefined, sessionId: null, costUsd: null, usage: [] };
      },
    };
    const executor = createHeadlessExecutor({ runAgent: neverSpawn, boardMcp: () => BOARD });
    const job = (input: Partial<AgentArgsInput> & Pick<AgentArgsInput, "access">) => ({
      cli: null,
      cwd: "/work",
      prompt: "p",
      timeoutMs: 5_000,
      input: { ...base, ...input },
    });
    await executor.run(conversation, job({ access: "edit" }));
    await executor.run(conversation, job({ access: "read-only", isolated: true }));
    expect(seen).toEqual([{ url: BOARD.url, token: BOARD.token }, undefined]);
  });

  it("reaches Claude Code's and Codex's argv", async () => {
    const seen: string[][] = [];
    const executor = createHeadlessExecutor({
      boardMcp: () => BOARD,
      runAgent: async (job) => {
        seen.push(job.args);
        return job.command === "codex"
          ? [
              JSON.stringify({ type: "thread.started", thread_id: SESSION_ID }),
              JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "ok" } }),
              JSON.stringify({ type: "turn.completed" }),
            ].join("\n")
          : JSON.stringify({ type: "result", subtype: "success", result: "ok" });
      },
    });
    const job = { cli: null, cwd: "/work", prompt: "p", timeoutMs: 5_000, input: { ...base, access: "edit" as const } };
    await executor.run(claudeDriver, job);
    await executor.run(codexDriver, job);
    const [claude, codex] = seen;
    expect(claude![claude!.indexOf("--mcp-config") + 1]).toMatch(/-mcp-.*mcp\.json$/);
    expect(claude).not.toContain("--strict-mcp-config");
    expect(codex!.join(" ")).toContain(`mcp_servers.${BRAND.id}.url="${BOARD.url}"`);
    expect(codex!.join(" ")).toContain(`mcp_servers.${BRAND.id}.bearer_token_env_var="${BOARD_TOKEN_ENV}"`);
    expect(codex!.join(" ")).not.toContain(BOARD.token);
  });
});

describe("confining Codex's file reads", () => {
  const answered = [
    JSON.stringify({ type: "thread.started", thread_id: SESSION_ID }),
    JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "{}" } }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n");
  const setup = (version: () => Promise<string | null>, platform: NodeJS.Platform = "linux") => {
    const seen: string[][] = [];
    const warnings: string[] = [];
    const notes: string[] = [];
    /** What had been said on the run each time the CLI was started. */
    const notesAtStart: string[][] = [];
    const executor = createHeadlessExecutor({
      runAgent: async (job) => {
        seen.push(job.args);
        notesAtStart.push([...notes]);
        return answered;
      },
      cliVersion: version,
      platform,
      log: { ...console, warn: (message: string) => void warnings.push(message) },
    });
    const run = async (cwd: string, extra: Partial<AgentArgsInput>, readDirs: string[] = []) => {
      await executor.run(codexDriver, {
        cli: null,
        cwd,
        onNote: (note) => void notes.push(note),
        readDirs,
        prompt: "p",
        timeoutMs: 5_000,
        input: { access: "read-only", sessionId: "", model: null, defaultBranch: null, ...extra },
      });
      return seen.at(-1)!;
    };
    return { run, warnings, notes, notesAtStart };
  };
  const tried = () => Promise.resolve("codex-cli 0.180.0");
  /** The folders the profile lets the run read, or null when it runs in the read-only sandbox. */
  const readable = (args: string[]): string[] | null => {
    const table = args.find((arg) => arg.includes(".filesystem="));
    expect(args.includes("--sandbox")).toBe(table === undefined);
    return table ? [...table.matchAll(/("(?:[^"\\]|\\.)*")="read"/g)].map((m) => JSON.parse(m[1]!) as string) : null;
  };
  const OWN = [":minimal", ":workspace_roots"];

  let fx: ReturnType<typeof createGitFixture>;
  let worktree = "";
  beforeEach(() => {
    fx = createGitFixture();
    worktree = join(fx.worktrees, "wt");
    git(fx.checkout, "worktree", "add", "--quiet", worktree, "feature");
  });
  afterEach(() => fx.cleanup());

  it("lets an isolated run read a linked worktree's shared git folder and its folders, and an untrusted one neither", async () => {
    const { run } = setup(tried);
    const shots = join(fx.root, "shots");
    const isolated = readable(await run(worktree, { isolated: true }, [shots]))!;
    expect(isolated.slice(0, 2)).toEqual(OWN);
    expect(isolated).toContain(await realpath(join(fx.checkout, ".git")));
    expect(isolated).toContain(shots);
    // Nothing else of the repository: not its checkout, which holds files the change doesn't.
    expect(isolated).not.toContain(fx.checkout);
    expect(readable(await run(worktree, { untrusted: true }, [shots]))).toEqual(OWN);
    // A checklist's draft is both, and what it reads is still anyone's.
    expect(readable(await run(worktree, { isolated: true, untrusted: true }, [shots]))).toEqual(OWN);
  });

  it("adds no git folder for a checkout that has its own inside, or a folder that is only below one", async () => {
    const { run } = setup(tried);
    expect(readable(await run(fx.checkout, { isolated: true }))).toEqual(OWN);
    const below = mkdtempSync(join(fx.checkout, "below-"));
    expect(readable(await run(below, { isolated: true }))).toEqual(OWN);
  });

  it("confines a no-tools run to its empty folder, whatever the job named", async () => {
    const { run } = setup(tried);
    expect(readable(await run(worktree, { access: "none" }, ["/shots/1"]))).toEqual(OWN);
    expect(readable(await run(worktree, { access: "none", untrusted: true }, ["/shots/1"]))).toEqual(OWN);
  });

  it("falls back to the read-only sandbox where the profile wasn't tried, or its version can't be read", async () => {
    // On Linux the note reads as if the run was confined, so the run and the log say it wasn't.
    const unconfined: Array<[() => Promise<string | null>, string]> = [
      [() => Promise.resolve("codex-cli 0.179.0"), "it is codex-cli 0.179.0"],
      [() => Promise.resolve("Codex 1.0"), 'it printed "Codex 1.0"'],
      [() => Promise.reject(new Error("no such file")), "no such file"],
    ];
    for (const [version, why] of unconfined) {
      const { run, warnings, notesAtStart } = setup(version);
      expect(readable(await run(worktree, { untrusted: true }))).toBeNull();
      expect(warnings).toEqual([expect.stringContaining(why)]);
      // Before the CLI starts, so a run that never comes back says it too.
      expect(notesAtStart).toEqual([[expect.stringContaining(why)]]);
    }
    // A no-tools run is another job, made by the seam.
    const noTools = setup(() => Promise.resolve("codex-cli 0.179.0"));
    await noTools.run(worktree, { access: "none" });
    expect(noTools.notesAtStart).toEqual([[expect.stringContaining("0.179.0")]]);
    const mac = setup(tried, "darwin");
    expect(readable(await mac.run(worktree, { untrusted: true }))).toBeNull();
    const confined = setup(tried);
    await confined.run(worktree, { untrusted: true });
    expect([mac.notes, mac.warnings, confined.notes, confined.warnings]).toEqual([[], [], [], []]);
  });

  // A shell script stands in for the CLI, so not on Windows, where no run takes the profile anyway.
  it.skipIf(process.platform === "win32")("asks the CLI the user set for its version, on a real run", async () => {
    const cli = join(fx.root, "my-codex");
    const argv = join(fx.root, "argv");
    const events = join(fx.root, "events");
    writeFileSync(events, answered);
    const executor = createHeadlessExecutor({ platform: "linux", log: { ...console, warn: () => {} } });
    const argsWith = async (version: string) => {
      writeFileSync(
        cli,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version}"; exit 0; fi\ncat > /dev/null\nprintf '%s\\n' "$@" > "${argv}"\ncat "${events}"\n`,
      );
      chmodSync(cli, 0o755);
      await executor.run(codexDriver, {
        cli,
        cwd: worktree,
        prompt: "p",
        timeoutMs: PROCESS_TEST_TIMEOUT,
        input: { access: "read-only", untrusted: true, sessionId: "", model: null, defaultBranch: null },
      });
      return readFileSync(argv, "utf8").split("\n");
    };
    expect(readable(await argsWith("codex-cli 0.180.0"))).toEqual(OWN);
    expect(readable(await argsWith("codex-cli 0.179.0"))).toBeNull();
  });

  // A version manager's wrapper: which Codex it starts depends on the folder and the environment it is started in.
  it.skipIf(process.platform === "win32")(
    "asks the version of the CLI the run's folder and environment pick",
    async () => {
      const cli = join(fx.root, "codex-wrapper");
      const events = join(fx.root, "events");
      writeFileSync(events, answered);
      writeFileSync(
        cli,
        `#!/bin/sh\nversion="\${PICKED:-$(cat .codex-version 2>/dev/null || echo none)}"\nif [ "$1" = --version ]; then echo "codex-cli $version"; exit 0; fi\ncat > /dev/null\nprintf '%s\\n' "$version" "$@" > "${join(fx.root, "argv")}"\ncat "${events}"\n`,
      );
      chmodSync(cli, 0o755);
      const executor = createHeadlessExecutor({ platform: "linux", log: { ...console, warn: () => {} } });
      const ranIn = async (picks: string, env?: Record<string, string>) => {
        const cwd = mkdtempSync(join(fx.root, "picks-"));
        writeFileSync(join(cwd, ".codex-version"), picks);
        await executor.run(codexDriver, {
          cli,
          cwd,
          prompt: "p",
          timeoutMs: PROCESS_TEST_TIMEOUT,
          ...(env ? { env } : {}),
          input: { access: "read-only", untrusted: true, sessionId: "", model: null, defaultBranch: null },
        });
        const [version, ...args] = readFileSync(join(fx.root, "argv"), "utf8").split("\n");
        return { version, confined: readable(args) !== null };
      };
      expect(await ranIn("0.180.0")).toEqual({ version: "0.180.0", confined: true });
      expect(await ranIn("0.179.0")).toEqual({ version: "0.179.0", confined: false });
      expect(await ranIn("0.180.0", { PICKED: "0.179.0" })).toEqual({ version: "0.179.0", confined: false });
    },
  );

  it("keeps the read-only sandbox for a run that keeps the user's config", async () => {
    const { run } = setup(tried);
    expect(readable(await run(worktree, {}))).toBeNull();
    const ticket = { untrusted: true, tools: ["mcp__jira__get_issue"], otherMcpServers: [] };
    expect(readable(await run(worktree, ticket))).toBeNull();
  });
});

describe("a no-tools request", () => {
  const noTools = {
    cli: null,
    cwd: "/caller/folder",
    readDirs: ["/shots/1"],
    prompt: "summarise",
    timeoutMs: 5_000,
    runTools: { scope: PR_SCOPE },
    input: {
      access: "none" as const,
      untrusted: true,
      budgetUsd: 1,
      sessionId: SESSION_ID,
      model: null,
      defaultBranch: null,
      tools: ["mcp__jira__get_issue"],
      deniedTools: ["mcp__jira__create*"],
      outputSchema: { type: "object", properties: {} },
    },
  };

  it("runs on Claude Code with no tools, in the caller's folder", async () => {
    const seen: string[][] = [];
    const cwds: string[] = [];
    const executor = createHeadlessExecutor({
      runAgent: async (job) => {
        seen.push(job.args);
        cwds.push(job.cwd);
        return JSON.stringify({ type: "result", subtype: "success", result: "ok", structured_output: {} });
      },
    });
    const { runTools: _runTools, ...job } = noTools;
    await executor.run(claudeDriver, job);
    expect(cwds).toEqual(["/caller/folder"]);
    expect(seen[0]![seen[0]!.indexOf("--tools") + 1]).toBe("");
    expect(seen[0]).toContain("--strict-mcp-config");
  });

  it("runs on Codex read-only and isolated, in an empty folder of the seam's own that is gone afterwards", async () => {
    const jobs: Array<{ cwd: string; args: string[]; empty: boolean }> = [];
    const executor = createHeadlessExecutor({
      runAgent: async (job) => {
        jobs.push({ cwd: job.cwd, args: job.args, empty: readdirSync(job.cwd).length === 0 });
        return [
          JSON.stringify({ type: "thread.started", thread_id: SESSION_ID }),
          JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: "{}" } }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n");
      },
    });
    // No minter: the fallback never mints run tools, so this doesn't throw.
    const outcome = await executor.run(codexDriver, noTools);
    expect(outcome.ok).toBe(true);
    const [job] = jobs;
    expect(job!.cwd).not.toBe("/caller/folder");
    expect(job!.cwd.startsWith(tmpdir())).toBe(true);
    expect(job!.cwd).toContain("-no-tools-");
    expect(job!.empty).toBe(true);
    expect(existsSync(job!.cwd)).toBe(false);
    expect(job!.args).toEqual(
      expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "--ephemeral"]),
    );
    expect(job!.args.join(" ")).not.toContain(RUN_SERVER_NAME);
    expect(job!.args).not.toContain("/shots/1");
  });

  it("gives a run() driver the fallback's folder and input, with nothing to reach beyond its prompt", async () => {
    const seen: DriverRunJob[] = [];
    const executor = createHeadlessExecutor({ runAgent: neverSpawn });
    await executor.run(
      customDriver("codex", async (job) => {
        seen.push(job);
        return okOutcome({ output: {} });
      }),
      { ...noTools, args: () => ["--claude-only"] },
    );
    expect(seen[0]!.cwd).toContain("-no-tools-");
    expect(seen[0]!.readDirs).toEqual([]);
    expect(seen[0]!.runTools).toBeUndefined();
    expect(seen[0]!.input).toMatchObject({ access: "read-only", isolated: true, ephemeral: true, untrusted: true });
    for (const key of ["tools", "deniedTools", "readDirs", "runTools", "ownMcp"]) {
      expect(seen[0]!.input).not.toHaveProperty(key);
    }
    expect(seen[0]!.input.outputSchema).toEqual({ type: "object", properties: {} });
  });

  it("asks what the job asks right before its process, on the fallback too, and starts nothing when it refuses", async () => {
    let spawned = 0;
    const executor = createHeadlessExecutor({
      runAgent: async () => {
        spawned++;
        return "";
      },
    });
    const refused = new Error("its leave from the board to start ran out");
    await expect(
      executor.run(codexDriver, {
        ...noTools,
        beforeStart: () => Promise.reject(refused),
      }),
    ).rejects.toBe(refused);
    expect(spawned).toBe(0);
  });

  it("starts no process when the run is stopped while what it asks before it starts is asked", async () => {
    let spawned = 0;
    const executor = createHeadlessExecutor({
      runAgent: async () => {
        spawned++;
        return "";
      },
    });
    const stopping = new AbortController();
    const stopped = new Error("the review timed out");
    const { runTools: _runTools, ...job } = noTools;
    await expect(
      executor.run(claudeDriver, {
        ...job,
        signal: stopping.signal,
        beforeStart: async () => stopping.abort(stopped),
      }),
    ).rejects.toBe(stopped);
    expect(spawned).toBe(0);
  });

  it("removes its folder when the run fails", async () => {
    let cwd = "";
    const executor = createHeadlessExecutor({
      runAgent: async (job) => {
        cwd = job.cwd;
        throw new Error("boom");
      },
    });
    await expect(executor.run(codexDriver, noTools)).rejects.toThrow("boom");
    expect(cwd).toContain("-no-tools-");
    expect(existsSync(cwd)).toBe(false);
  });
});

describe("a custom run() driver works at every call site", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  beforeEach(() => {
    repo = createGitFixture();
  }, PROCESS_TEST_TIMEOUT);
  afterEach(() => repo.cleanup());

  const checklistDir = mkdtempSync(join(tmpdir(), "seam-checklist-"));
  writeFileSync(join(checklistDir, "package.json"), JSON.stringify({ packageManager: "pnpm@11.2.0" }));
  writeFileSync(join(checklistDir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  afterAll(() => rmSync(checklistDir, { recursive: true, force: true }));

  it("structuredRun passes readDirs, signal and timeout to a run() driver", async () => {
    const seen: DriverRunJob[] = [];
    const controller = new AbortController();
    const driver = customDriver("codex", async (job) => {
      seen.push(job);
      return okOutcome({ output: { answer: "yes" }, costUsd: 0.02 });
    });
    const out = await runStructured({
      executor: createHeadlessExecutor({ runAgent: neverSpawn }),
      driver,
      cli: "/opt/codex",
      cwd: "/w",
      readDirs: ["/extra"],
      prompt: "check",
      timeoutMs: 7_500,
      signal: controller.signal,
      input: {
        access: "read-only",
        isolated: true,
        ephemeral: true,
        budgetUsd: 1,
        sessionId: "",
        model: "m",
        defaultBranch: null,
        outputSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      },
      schema: z.object({ answer: z.string() }),
      what: "check",
    });
    expect(out).toEqual({ output: { answer: "yes" }, costUsd: 0.02, usage: [] });
    expect(seen[0]).toMatchObject({ cwd: "/w", readDirs: ["/extra"], timeoutMs: 7_500, signal: controller.signal });
  });

  it("board reviewer routes both Claude Code and non-Claude providers through driver.run() with readDirs", async () => {
    const seen: Array<{ harness: AgentHarness; readDirs: readonly string[]; cwd: string }> = [];
    const executor = createHeadlessExecutor({
      runAgent: neverSpawn,
      driverFor: (harness) =>
        customDriver(harness, async (job) => {
          seen.push({ harness, readDirs: job.readDirs, cwd: job.cwd });
          return okOutcome({ output: { summary: `Clean from ${harness}`, findings: [] }, costUsd: 0.1 });
        }),
    });
    const review = createHeadlessReviewer(executor);

    const claudeOut = await review({
      provider: "claude-code",
      cli: null,
      cwd: "/repo",
      prompt: "review claude",
      model: "sonnet",
      addDirs: ["/data/shots/1"],
    });
    const codexOut = await review({
      provider: "codex",
      cli: null,
      cwd: "/repo",
      prompt: "review codex",
      model: "gpt-5.5",
      addDirs: ["/data/shots/1", "/data/shots/2"],
    });

    expect(claudeOut.summary).toBe("Clean from claude-code");
    expect(codexOut.summary).toBe("Clean from codex");
    expect(seen).toEqual([
      { harness: "claude-code", readDirs: ["/data/shots/1"], cwd: "/repo" },
      { harness: "codex", readDirs: ["/data/shots/1", "/data/shots/2"], cwd: "/repo" },
    ]);
  });

  it("issue import routes Claude GitHub, Claude ticket and Codex GitHub imports through driver.run()", async () => {
    const seen: Array<{
      harness: AgentHarness;
      env: Record<string, string>;
      access: string;
      tools?: readonly string[];
    }> = [];
    const executor = createHeadlessExecutor({
      runAgent: neverSpawn,
      driverFor: (harness) =>
        customDriver(harness, async (job) => {
          seen.push({ harness, env: job.env, access: job.input.access, tools: job.input.tools });
          return okOutcome({
            output: { found: true, title: `Imported via ${harness}`, description: "Details", labels: ["bug"] },
            costUsd: 0.01,
          });
        }),
    });
    const runImport = async (run: ImportRun) =>
      (await runImportAgent({ agent: executor, cliFor: () => null }, run)).output.title;
    const base = { model: "haiku", budgetUsd: 0.2, prompt: "Turn it into a task.", importTools: [], denyTools: [] };

    expect(await runImport({ ...base, kind: "summary", provider: "claude-code" })).toBe("Imported via claude-code");
    expect(
      await runImport({
        ...base,
        kind: "ticket",
        provider: "claude-code",
        importTools: ["mcp__jira__get_issue"],
        denyTools: ["mcp__jira__create*"],
      }),
    ).toBe("Imported via claude-code");
    expect(await runImport({ ...base, kind: "summary", provider: "codex" })).toBe("Imported via codex");

    expect(seen).toEqual([
      { harness: "claude-code", env: {}, access: "none", tools: undefined },
      {
        harness: "claude-code",
        env: { MCP_CONNECTION_NONBLOCKING: "false" },
        access: "read-only",
        tools: ["mcp__jira__get_issue"],
      },
      { harness: "codex", env: {}, access: "read-only", tools: undefined },
    ]);
  });

  // Both run on a machine's runner: Cortex has no agent to ask (cortex.ts), and sends a checklist to a machine.
  it("settings Ask and project checklist run through the shared executor's driver.run()", async () => {
    const called: string[] = [];
    const driverFor = (harness: AgentHarness) =>
      customDriver(harness, async (job) => {
        if (job.prompt.includes("find a setting")) {
          called.push("ask");
          return okOutcome({
            output: { settingId: "sail.engine.quiet-hours", answer: "Use quiet hours." },
            costUsd: 0.003,
          });
        }
        called.push("checklist");
        return okOutcome({
          output: {
            checks: [
              {
                label: "pnpm 11",
                program: "pnpm",
                args: ["--version"],
                exitCode: 0,
                minVersion: "11",
                stdoutMatches: null,
                fix: null,
              },
            ],
          },
          costUsd: 0.005,
        });
      });
    const h = createTestHarness({ role: "runner", integrations: { runAgent: neverSpawn, driverFor } });
    h.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });

    const askRes = await h.request("/api/settings/ask", {
      method: "POST",
      json: {
        question: "How do I pause at night?",
        entries: [
          {
            id: "sail.engine.quiet-hours",
            title: "Quiet hours",
            description: "No agent runs start in this window.",
            location: "Sail",
            keywords: [],
          },
        ],
      },
    });
    expect((await askRes.json()) as AskSettingsResult).toEqual({
      ok: true,
      settingId: "sail.engine.quiet-hours",
      answer: "Use quiet hours.",
      costUsd: 0.003,
    });

    const operation = projectChecklistOperation({
      agent: createHeadlessExecutor({ runAgent: neverSpawn, driverFor }),
      cliFor: () => null,
    });
    const proposal = (await operation.run({
      args: { provider: "claude-code", model: null, effort: null, budgetUsd: 0.25, prompt: "Propose checks." },
      cwd: checklistDir,
      signal: new AbortController().signal,
      update: () => {},
      exec: () => Promise.reject(new Error("runs nothing")),
    })) as ChecklistProposal;
    expect(proposal).toMatchObject({ checks: [{ program: "pnpm" }], costUsd: 0.005, suggestedVerify: null });
    expect(proposal.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(called).toEqual(["ask", "checklist"]);
  });

  // The Sail runner runs in a machine's runner, on its own folders.
  it("Sail runner supports a run() driver with session callback, run tools, abort and timeout", async () => {
    const h = createTestHarness({ role: "runner" });
    h.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    const project = h.services.projects.create({ title: "App", workspaceRoot: repo.checkout });
    const task = h.services.tasks.create({
      projectId: project.id,
      title: "Add seam",
      plan: { phases: [{ title: "Build", steps: [{ title: "a" }] }] },
    });
    const tokens = createRunTokens();
    const seen: DriverRunJob[] = [];
    let abortable = false;
    let tokenLiveDuringRun = false;
    const executor = createHeadlessExecutor({
      runAgent: neverSpawn,
      runTools: {
        mint: (runId, scope, ttlMs) => {
          const { token, revoke } = tokens.mint(runId, scope, ttlMs);
          return { url: "http://127.0.0.1:4317/mcp/run", token, revoke };
        },
      },
      driverFor: (harness) =>
        customDriver(
          harness,
          async (job) => {
            seen.push(job);
            if (abortable) {
              return new Promise<AgentOutcome>((_resolve, reject) => {
                job.signal?.addEventListener(
                  "abort",
                  () => reject(job.signal?.reason instanceof Error ? job.signal.reason : new Error("aborted")),
                  { once: true },
                );
              });
            }
            tokenLiveDuringRun = Boolean(job.runTools && tokens.resolve(job.runTools.token) !== null);
            job.onSessionId?.(SESSION_ID);
            return okOutcome({
              result: "reviewed",
              output: { summary: "Looks good", issues: [] },
              sessionId: SESSION_ID,
              costUsd: 0.12,
            });
          },
          { runTokenFromEnv: harness === "codex" },
        ),
    });

    const runner = createSailRunner({
      services: () => h.services,
      t3: {
        status: () => ({
          detected: false,
          origin: null,
          environmentId: null,
          label: null,
          liveStatus: "off",
          error: null,
        }),
        test: async () => {
          throw new Error("no T3");
        },
        launchTaskThread: async () => {
          throw new Error("no T3");
        },
        sendToThread: async () => {},
        threadWorkspace: async () => null,
        retryPreparation: async () => {},
      },
      worktreesDir: repo.worktrees,
      executor,
      log: { warn: () => {} },
    });

    const makeRun = (): SailRun => ({
      id: randomUUID(),
      automation: "review-prs",
      taskId: task.id,
      projectId: project.id,
      dedupeKey: "k",
      status: "running",
      summary: "review",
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

    // 1. Codex run with runTools, session id callback, timeoutMinutes.
    const patched: Array<{ sessionId?: string | null }> = [];
    const res = await runner.start(
      {
        run: makeRun(),
        prompt: "Review it",
        operation: "taskRun",
        options: { runner: "headless", timeoutMinutes: 7, modelChoice: { provider: "codex", model: "gpt-5.5-codex" } },
        access: "read-only",
        outputSchema: PR_REVIEW_OUTPUT_SCHEMA,
        runTools: PR_SCOPE,
      },
      (p) => patched.push(p),
    );
    expect(res).toMatchObject({
      runner: "headless",
      sessionId: SESSION_ID,
      costUsd: 0.12,
      output: { summary: "Looks good", issues: [] },
    });
    expect(patched.some((p) => p.sessionId === SESSION_ID)).toBe(true);
    expect(seen[0]!.timeoutMs).toBe(7 * 60_000);
    expect(seen[0]!.runTools?.url).toBe("http://127.0.0.1:4317/mcp/run");
    expect(seen[0]!.env[RUN_TOKEN_ENV]).toBe(seen[0]!.runTools?.token);
    expect(tokenLiveDuringRun).toBe(true);
    expect(tokens.size()).toBe(0);

    // 2. Abort signal propagates to driver.run() and revokes runTools.
    abortable = true;
    const stop = new AbortController();
    const pending = runner.start(
      {
        run: makeRun(),
        prompt: "Wait",
        operation: "taskRun",
        options: { runner: "headless", modelChoice: { provider: "codex", model: "gpt-5.5-codex" } },
        access: "read-only",
        runTools: PR_SCOPE,
        signal: stop.signal,
      },
      () => {},
    );
    // The run makes a git worktree before the driver starts, which can take seconds on a Windows runner.
    try {
      await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: PROCESS_TEST_TIMEOUT });
      expect(tokens.size()).toBe(1);
    } finally {
      // Even when the wait fails, so the run lets go of the worktrees folder before afterEach removes it.
      stop.abort(new Error("cancelled by test"));
    }
    await expect(pending).rejects.toThrow("cancelled by test");
    expect(tokens.size()).toBe(0);
  });
});
