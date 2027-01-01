import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { HEADLESS_CAPABILITIES, type AgentHarness } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRunTokens, RUN_SERVER_NAME, RUN_TOKEN_ENV, type RunToolScope } from "../../mcp/runTokens.ts";
import {
  BOARD_TOKEN_ENV,
  boardMcpConfig,
  claudeDriver,
  type AgentArgsInput,
  type AgentOutcome,
  type DriverRunJob,
  type HeadlessDriver,
} from "./headlessAgent.ts";
import { codexDriver } from "./headlessDrivers.ts";
import { createHeadlessExecutor, withServedTools } from "./headlessExecutor.ts";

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
});

describe("the folder tools a run is served", () => {
  const scopeOf = (
    driver: Pick<HeadlessDriver, "serves">,
    input: Partial<AgentArgsInput> & Pick<AgentArgsInput, "access">,
  ) =>
    withServedTools(
      driver,
      { cwd: "/w", input: { sessionId: SESSION_ID, model: null, defaultBranch: null, ...input } },
      [],
    );
  const folder = { root: "/w", readDirs: [] };

  it("go on Claude Code only to the runs with no shell, and git's outer repository only to the trusted ones", () => {
    expect(scopeOf(claudeDriver, { access: "read-only", untrusted: true })).toEqual({ workspace: folder });
    expect(scopeOf(claudeDriver, { access: "read-only", untrusted: true, isolated: true })).toEqual({
      workspace: folder,
    });
    expect(scopeOf(claudeDriver, { access: "read-only", isolated: true })).toEqual({
      workspace: { ...folder, outerRepo: true },
    });
    // These keep the shell, or have no tools at all.
    expect(scopeOf(claudeDriver, { access: "read-only" })).toBeNull();
    expect(scopeOf(claudeDriver, { access: "edit", untrusted: true })).toBeNull();
    expect(scopeOf(claudeDriver, { access: "none", untrusted: true })).toBeNull();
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
    const { serves: _serves, ...claude } = claudeDriver;
    const conversation: HeadlessDriver = {
      ...claude,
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
});
