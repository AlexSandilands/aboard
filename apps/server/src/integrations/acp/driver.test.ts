import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BRAND, CLOUD_MCP_NAME, LOCAL_MCP_NAME } from "@repo/contracts";
import {
  FAKE_GEMINI_DIR,
  FAKE_SESSION_ID,
  fakeAcpEnv,
  startRunToolsServer,
  writeFakeAcpAgent,
  type FakeAcpPlan,
} from "../../test/fakeAcpAgent.ts";
import { git } from "../../test/gitRepo.ts";
import { ownFetch } from "../../test/ownFetch.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import type { AgentArgsInput } from "../agents/headlessAgent.ts";
import { antigravityDriver } from "../agents/headlessDrivers.ts";
import { runPolicy } from "../agents/runPolicy.ts";
import { antigravityAcpProfile, EDIT_CLI_DIR } from "./antigravity.ts";
import { answerPermission, judgeCall, sweepStaleAcpDirs } from "./driver.ts";
import { tokens } from "../usage/usageFiles.ts";
import { createHeadlessExecutor, type HeadlessExecutor, type RunToolsMinter } from "../agents/headlessExecutor.ts";

// The ACP driver end to end: the executor, Antigravity's profile, a real `/mcp/run` endpoint and a fake agent that
// speaks ACP as agy 1.5.21 does (test/fakeAcpAgent.ts).

const SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes"] },
    summary: { type: "string" },
  },
  required: ["verdict", "summary"],
} as const;

const RUN = "mcp_aboard-run_";
/** Whether a run's folder links the user's files; on Windows it copies them (antigravity.ts linkTo). */
const FILES_LINKED = process.platform !== "win32";

/** ACP's extension field on session/new. */
const META = "_meta";

describe("the ACP driver (Antigravity)", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let agent: ReturnType<typeof writeFakeAcpAgent>;
  let server: Awaited<ReturnType<typeof startRunToolsServer>>;
  let executor: HeadlessExecutor;
  let base = "";
  let repo = "";
  let shots = "";
  let outside = "";
  let n = 0;

  beforeAll(async () => {
    agent = writeFakeAcpAgent();
    server = await startRunToolsServer();
    executor = createHeadlessExecutor({ runTools: server.minter });
    base = mkdtempSync(join(tmpdir(), `${BRAND.id}-acp-test-`));
    repo = join(base, "repo");
    shots = join(base, "shots");
    outside = join(base, "outside");
    for (const dir of [repo, shots, outside]) mkdirSync(dir);
    writeFileSync(join(repo, "README.md"), "# probe repo\nhello world\n");
    writeFileSync(join(shots, "shot.png"), "png");
    writeFileSync(join(outside, "secret.txt"), "outside-secret\n");
    symlinkSync(outside, join(repo, "link-out"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "add", "README.md");
    git(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "first");
    writeFileSync(join(repo, "README.md"), "# probe repo\nhello world, changed\n");
  });

  afterAll(async () => {
    await agent.cleanup();
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  const input = (extra: Partial<AgentArgsInput> = {}): AgentArgsInput => ({
    access: "read-only",
    untrusted: true,
    budgetUsd: 1,
    sessionId: "",
    model: null,
    defaultBranch: "main",
    ...extra,
  });

  /** Runs one job on the fake agent; returns the outcome and what the agent logged. */
  async function runPlan(plan: FakeAcpPlan, extra: Partial<AgentArgsInput> = {}) {
    const log = join(base, `log-${++n}.jsonl`);
    const outcome = await executor.run(antigravityDriver, {
      cli: agent.cli,
      cwd: repo,
      readDirs: [shots],
      prompt: "Review it.",
      input: input(extra),
      timeoutMs: 20_000,
      env: fakeAcpEnv(plan, log),
    });
    return { outcome, log: readLog(log) };
  }

  const readLog = (path: string): Array<Record<string, unknown>> =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
  const events = (log: Array<Record<string, unknown>>, event: string) => log.filter((e) => e.event === event);
  const request = (log: Array<Record<string, unknown>>, method: string) =>
    log.find((e) => e.event === "request" && e.method === method)?.params as Record<string, unknown> | undefined;

  it("starts the agent in an empty folder with a config folder of its own, the run's server and its instructions", async () => {
    const { outcome, log } = await runPlan({
      turns: [[{ say: "All good." }]],
    });
    expect(outcome).toMatchObject({
      ok: true,
      result: "All good.",
      sessionId: null,
    });
    const start = log.find((e) => e.event === "start")!;
    const argv = start.argv as string[];
    expect(argv[0]).toBe("acp");
    const geminiDir = argv[argv.indexOf("--gemini-dir") + 1]!;
    expect(start.cwd).not.toBe(repo);
    // Both folders are gone once the run ends.
    expect(existsSync(geminiDir)).toBe(false);
    expect(existsSync(start.cwd as string)).toBe(false);
    const session = request(log, "session/new")!;
    const mcpServers = session.mcpServers as Array<{
      name: string;
      headers: Array<{ name: string; value: string }>;
    }>;
    expect(mcpServers).toHaveLength(1);
    expect(mcpServers[0]!.name).toBe("aboard-run");
    expect(mcpServers[0]!.headers[0]!.name).toBe("Authorization");
    const { antigravity } = session[META] as {
      antigravity: { systemPrompt: { append: string }; eagerMcpServers: string[] };
    };
    // Loaded at once, so its tools keep the names the instructions give.
    expect(antigravity.eagerMcpServers).toEqual(["aboard-run"]);
    const { append } = antigravity.systemPrompt;
    expect(append).toContain(`The folder you work on is ${repo}`);
    expect(append).toContain(`${RUN}git_diff`);
    expect(append).toContain(shots);
    // Nothing to reopen, and the run says so.
    expect(outcome.notes?.join(" ")).toContain("can't be reopened");
    // The run's token is revoked with it.
    expect(server.tokens.size()).toBe(0);
  });

  it("gives a run the user's own MCP servers it names, from agy's own config, and only the tools its rules name", async () => {
    const home = join(base, "home");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          jira: { command: "jira-mcp", args: ["--site", "x"], env: { JIRA_TOKEN: "t0ken" } },
          github: { serverUrl: "https://example.com/mcp", headers: { Authorization: "Bearer g" } },
        },
      }),
    );
    const withHome = createHeadlessExecutor({ runTools: server.minter, userHome: home });
    const run = async (tools: string[], plan: FakeAcpPlan) => {
      const log = join(base, `log-${++n}.jsonl`);
      const outcome = await withHome.run(antigravityDriver, {
        cli: agent.cli,
        cwd: repo,
        prompt: "Read PROJ-1.",
        input: input({ tools, deniedTools: ["mcp__jira__create*"] }),
        timeoutMs: 20_000,
        env: fakeAcpEnv(plan, log),
      });
      return { outcome, log: readLog(log) };
    };
    const { log } = await run(["mcp__jira__get_issue", "mcp__jira__search_*", "WebFetch"], {
      turns: [
        [
          { ask: { name: "mcp_jira_get_issue", kind: "other" } },
          { ask: { name: "mcp_jira_search_issues", kind: "other" } },
          { ask: { name: "mcp_github_list_repos", kind: "other" } },
          { say: "never said" },
        ],
      ],
    });
    // Only the server the rules name goes to session/new, as agy's config has it; the board writes nothing there.
    const session = request(log, "session/new")!;
    const servers = session.mcpServers as Array<Record<string, unknown>>;
    expect(servers.map((entry) => entry.name)).toEqual(["aboard-run", "jira"]);
    expect(session[META]).toMatchObject({ antigravity: { eagerMcpServers: ["aboard-run", "jira"] } });
    expect(servers[1]).toEqual({
      name: "jira",
      command: "jira-mcp",
      args: ["--site", "x"],
      env: [{ name: "JIRA_TOKEN", value: "t0ken" }],
    });
    expect(events(log, "permission").map((e) => [e.name, e.allowed])).toEqual([
      ["mcp_jira_get_issue", true],
      ["mcp_jira_search_issues", true],
      ["mcp_github_list_repos", false],
    ]);
    // A write-looking tool is refused even where a rule would let it through.
    const writes = await run(["mcp__jira"], { turns: [[{ ask: { name: "mcp_jira_create_issue", kind: "other" } }]] });
    expect(events(writes.log, "permission").map((e) => [e.name, e.allowed])).toEqual([
      ["mcp_jira_create_issue", false],
    ]);
    // A server agy doesn't have refuses the run before it starts, saying so.
    const missing = run(["mcp__linear__get_issue"], { turns: [[{ say: "x" }]] });
    await expect(missing).rejects.toThrow('The MCP server "linear" isn\'t installed in Antigravity');
  });

  it("starts no agent when the run is stopped while what it asks before it starts is asked", async () => {
    const log = join(base, `log-${++n}.jsonl`);
    const stopping = new AbortController();
    const stopped = new Error("the review timed out");
    await expect(
      executor.run(antigravityDriver, {
        cli: agent.cli,
        cwd: repo,
        readDirs: [shots],
        prompt: "Review it.",
        input: input(),
        timeoutMs: 20_000,
        env: fakeAcpEnv({ turns: [[{ say: "All good." }]] }, log),
        signal: stopping.signal,
        // A start lease's renewal, answered after the run was stopped.
        beforeStart: async () => stopping.abort(stopped),
      }),
    ).rejects.toBe(stopped);
    expect(events(readLog(log), "start")).toEqual([]);
  });

  it("answers permission requests by the run's policy and counts the refusals", async () => {
    const { outcome, log } = await runPlan({
      turns: [
        [
          {
            ask: {
              name: "read_file",
              kind: "read",
              path: join(repo, "README.md"),
            },
          },
          {
            ask: {
              name: "read_file",
              kind: "read",
              path: join(shots, "shot.png"),
            },
          },
          {
            ask: {
              name: "read_file",
              kind: "read",
              path: join(repo, "..", "outside", "secret.txt"),
            },
          },
          { say: "never said" },
        ],
      ],
    });
    // A refusal ends agy's turn (fixture acp-permission-deny-ends-turn.jsonl), so the hook refuses first.
    expect(events(log, "permission").map((e) => [e.name, e.allowed])).toEqual([
      ["read_file", true],
      ["read_file", true],
      ["read_file", false],
    ]);
    expect(outcome.notes?.join(" ")).toContain("Antigravity was refused 1 tool call its run doesn't allow: read_file.");
    // The turn ended at the refusal, with nothing said.
    expect(outcome).toMatchObject({ ok: false, error: "no result returned" });
  });

  it("applies the same policy in the hook, so a refused call fails and the turn carries on", async () => {
    const { log } = await runPlan({
      turns: [
        [
          {
            hook: {
              name: "read_file",
              args: { Path: join(repo, "README.md") },
            },
          },
          {
            hook: {
              name: "read_file",
              args: { Path: join(shots, "shot.png") },
            },
          },
          {
            hook: {
              name: "read_file",
              args: { Path: join(outside, "secret.txt") },
            },
          },
          {
            hook: {
              name: "read_file",
              args: { Path: join(repo, "link-out", "secret.txt") },
            },
          },
          { hook: { name: "read_file", args: { Path: "README.md" } } },
          { hook: { name: `${RUN}git_diff`, args: {} } },
          { hook: { name: "search_web", args: { query: "x" } } },
          { hook: { name: "run_command", args: { CommandLine: "ls" } } },
          { hook: { name: "schedule", args: { DurationSeconds: 60 } } },
          { hook: { name: "send_message", args: { Recipient: "x" } } },
          { hook: { name: "invoke_subagent", args: {} } },
          { hook: { name: "ask_question", args: {} } },
          { say: "done" },
        ],
      ],
    });
    const decisions = events(log, "hook").map((e) => [
      e.name,
      (e.decision as { decision?: string } | null)?.decision ?? "pass",
    ]);
    expect(decisions).toEqual([
      ["read_file", "pass"],
      ["read_file", "pass"],
      ["read_file", "deny"],
      ["read_file", "deny"],
      ["read_file", "deny"],
      [`${RUN}git_diff`, "pass"],
      ["search_web", "deny"],
      ["run_command", "deny"],
      ["schedule", "deny"],
      ["send_message", "deny"],
      ["invoke_subagent", "deny"],
      ["ask_question", "deny"],
    ]);
    const reason = (events(log, "hook")[6]!.decision as { reason: string }).reason;
    expect(reason).toBe("Refused: search_web is turned off in this run.");
  });

  it("counts the calls the hook refused, which agy reports as failed updates", async () => {
    const denied = (name: string) => ({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: `call_${name}`,
        name,
        status: "failed",
        kind: "search",
        rawOutput: `tool call denied by pre-tool hook: Refused: ${name} is turned off in this run.`,
      },
    });
    const { outcome } = await runPlan({
      turns: [[denied("search_web"), denied("search_web"), denied("run_command"), { say: "done" }]],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.notes?.join(" ")).toContain(
      "Antigravity was refused 3 tool calls its run doesn't allow: search_web ×2, run_command.",
    );
  });

  it("says the lockdown hook couldn't run when that is why the run failed", async () => {
    const { outcome } = await runPlan({
      turns: [
        [
          {
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_1",
              name: "read_file",
              status: "failed",
              kind: "read",
              rawOutput:
                'JSON hook "jsonhook__aboard-lockdown_PreToolUse_0_0" failed: command failed: exit status 127, stderr: node: not found',
            },
          },
        ],
      ],
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/^no result returned; its lockdown hook couldn't run \(JSON hook .* exit status 127/);
  });

  it("fails the run when a call the policy refuses completes anyway, as it would if the hook didn't run", async () => {
    const { outcome } = await runPlan(
      {
        turns: [
          [
            {
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_1",
                name: "search_web",
                status: "completed",
                kind: "search",
                rawOutput: "results",
              },
            },
            { mcp: { tool: "submit_result", args: { verdict: "approve", summary: "fine" } } },
          ],
        ],
      },
      { outputSchema: SCHEMA },
    );
    expect(outcome).toMatchObject({ ok: false, output: undefined });
    expect(outcome.error).toMatch(/^Antigravity ran search_web although this run refuses it/);
  });

  it("lets a completed read inside the folder and a completed run tool go", async () => {
    const done = (name: string, kind: string, path?: string) => ({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: `call_${name}`,
        name,
        status: "completed",
        kind,
        ...(path ? { locations: [{ path }] } : {}),
      },
    });
    const { outcome } = await runPlan({
      turns: [[done("read_file", "read", join(repo, "README.md")), done(`${RUN}git_diff`, "other"), { say: "ok" }]],
    });
    expect(outcome).toMatchObject({ ok: true, result: "ok" });
  });

  it("takes agy's error reply as the failure only when the reply opens with it, and never over a handed-in answer", async () => {
    const quoted = await runPlan({ turns: [[{ say: "The log says: ⚠ agent executor error: boom" }]] });
    expect(quoted.outcome).toMatchObject({ ok: true });
    const real = await runPlan({ turns: [[{ say: "\n⚠ agent executor error: building toolbox: bad schema" }]] });
    expect(real.outcome).toMatchObject({ ok: false, error: "building toolbox: bad schema" });
    const answered = await runPlan(
      {
        turns: [
          [
            { mcp: { tool: "submit_result", args: { verdict: "approve", summary: "ok" } } },
            { say: "⚠ agent executor error: late" },
          ],
        ],
      },
      { outputSchema: SCHEMA },
    );
    expect(answered.outcome).toMatchObject({ ok: true, output: { verdict: "approve", summary: "ok" } });
  });

  it("refuses every read in a no-tools run, and gives it only the result tool", async () => {
    const { outcome, log } = await runPlan(
      {
        turns: [
          [
            {
              hook: {
                name: "read_file",
                args: { Path: join(repo, "README.md") },
              },
            },
            { hook: { name: `${RUN}submit_result`, args: {} } },
            { hook: { name: `${RUN}list_files`, args: {} } },
            {
              mcp: {
                tool: "submit_result",
                args: { verdict: "approve", summary: "fine" },
              },
            },
            { mcp: { tool: "list_files", args: {} } },
          ],
        ],
      },
      { access: "none", untrusted: false, outputSchema: SCHEMA },
    );
    expect(events(log, "hook").map((e) => (e.decision as { decision?: string } | null)?.decision ?? "pass")).toEqual([
      "deny",
      "pass",
      "deny",
    ]);
    // list_files isn't even asked for: the policy refuses it, and the turn ends there.
    expect(events(log, "mcp")).toHaveLength(1);
    expect(outcome).toMatchObject({
      ok: true,
      output: { verdict: "approve", summary: "fine" },
    });
    expect(request(log, "session/new")![META]).toMatchObject({
      antigravity: {
        systemPrompt: {
          append: expect.stringContaining("no tools to read files"),
        },
      },
    });
  });

  it("takes the run's tools called through agy's call_mcp_tool, and counts no refusal for them", async () => {
    const answer = { verdict: "approve", summary: "fine" };
    const submit = { mcp: { tool: "submit_result", args: answer, proxied: true } };
    const review = await runPlan(
      { turns: [[{ mcp: { tool: "git_status", args: {}, proxied: true } }, submit]] },
      { outputSchema: SCHEMA },
    );
    expect(events(review.log, "mcp").map((e) => [e.tool, e.isError])).toEqual([
      ["git_status", false],
      ["submit_result", false],
    ]);
    expect(review.outcome).toMatchObject({ ok: true, output: answer });
    expect(review.outcome.notes?.join(" ")).not.toContain("was refused");

    const none = await runPlan({ turns: [[submit]] }, { access: "none", untrusted: false, outputSchema: SCHEMA });
    expect(none.outcome).toMatchObject({ ok: true, output: answer });
    expect(none.outcome.notes?.join(" ")).not.toContain("was refused");

    // A run tool a no-tools run doesn't have is refused in the hook, under its own name, and the turn carries on.
    const other = await runPlan(
      { turns: [[{ mcp: { tool: "list_files", args: {}, proxied: true } }, submit]] },
      { access: "none", untrusted: false, outputSchema: SCHEMA },
    );
    expect(events(other.log, "mcp").map((e) => e.tool)).toEqual(["submit_result"]);
    expect(other.outcome).toMatchObject({ ok: true, output: answer });
    expect(other.outcome.notes?.join(" ")).toContain(
      `Antigravity was refused 1 tool call its run doesn't allow: ${RUN}list_files.`,
    );
  });

  it("gives a no-tools run with no schema no server at all", async () => {
    const { outcome, log } = await runPlan({ turns: [[{ say: "# Summary" }]] }, { access: "none", untrusted: false });
    expect(outcome).toMatchObject({ ok: true, result: "# Summary" });
    const session = request(log, "session/new")!;
    expect(session.mcpServers).toEqual([]);
    expect((session[META] as { antigravity: object }).antigravity).not.toHaveProperty("eagerMcpServers");
  });

  describe("the result tool", () => {
    it("takes a valid call as the run's output", async () => {
      const { outcome, log } = await runPlan(
        {
          turns: [
            [
              {
                mcp: {
                  tool: "submit_result",
                  args: { verdict: "approve", summary: "ok" },
                },
              },
              { say: "Handed in." },
            ],
          ],
        },
        { outputSchema: SCHEMA },
      );
      expect(events(log, "mcp")[0]).toMatchObject({
        isError: false,
        text: expect.stringContaining("Answer received"),
      });
      expect(outcome).toMatchObject({
        ok: true,
        output: { verdict: "approve", summary: "ok" },
        result: "Handed in.",
      });
    });

    it("refuses a call that doesn't match the schema, and takes the fixed one", async () => {
      const { outcome, log } = await runPlan(
        {
          turns: [
            [
              {
                mcp: {
                  tool: "submit_result",
                  args: { verdict: "maybe", summary: "?" },
                },
              },
              {
                mcp: {
                  tool: "submit_result",
                  args: { verdict: "request_changes", summary: "fix it" },
                },
              },
            ],
          ],
        },
        { outputSchema: SCHEMA },
      );
      expect(events(log, "mcp").map((e) => e.isError)).toEqual([true, false]);
      expect(outcome).toMatchObject({
        ok: true,
        output: { verdict: "request_changes" },
      });
    });

    it("asks once more when the turn ends without one, in the same conversation", async () => {
      const { outcome, log } = await runPlan(
        {
          turns: [
            [{ say: "I think it is fine." }],
            [
              {
                mcp: {
                  tool: "submit_result",
                  args: { verdict: "approve", summary: "fine" },
                },
              },
            ],
          ],
        },
        { outputSchema: SCHEMA },
      );
      const prompts = log.filter((e) => e.event === "request" && e.method === "session/prompt");
      expect(prompts).toHaveLength(2);
      expect(JSON.stringify(prompts[1]!.params)).toContain(`${RUN}submit_result now`);
      expect(outcome).toMatchObject({
        ok: true,
        output: { verdict: "approve", summary: "fine" },
      });
    });
  });

  describe("the folder tools", () => {
    const call = (tool: string, args: Record<string, unknown>) => runPlan({ turns: [[{ mcp: { tool, args } }]] });
    const text = async (tool: string, args: Record<string, unknown>) => {
      const { log } = await call(tool, args);
      return events(log, "mcp")[0] as { isError: boolean; text: string };
    };

    it("lists, searches and reads git history inside the checkout", async () => {
      expect((await text("list_files", {})).text).toContain("README.md");
      expect((await text("list_files", { path: shots })).text).toContain("shot.png");
      expect((await text("search_files", { pattern: "hello" })).text).toContain("README.md:2:hello world, changed");
      expect((await text("git_status", {})).text).toContain("M README.md");
      expect((await text("git_log", {})).text).toContain("first");
      expect((await text("git_diff", { base: "HEAD" })).text).toContain("+hello world, changed");
      expect((await text("git_merge_base", { base: "main" })).text).toMatch(/^[0-9a-f]{40}$/);
      expect((await text("git_show", { ref: "HEAD" })).text).toContain("first");
    });

    it("refuses a path outside the run's folders through every tool, links included", async () => {
      for (const [tool, args] of [
        ["list_files", { path: outside }],
        ["list_files", { path: "../outside" }],
        ["list_files", { path: "link-out" }],
        ["search_files", { pattern: "secret", path: outside }],
        ["git_diff", { base: "HEAD", path: "../outside/secret.txt" }],
        ["git_log", { path: "link-out/secret.txt" }],
        ["git_show", { ref: "HEAD", path: outside }],
      ] as const) {
        const result = await text(tool, args);
        expect(result, `${tool} ${JSON.stringify(args)}`).toMatchObject({
          isError: true,
        });
        expect(result.text).toMatch(/outside the folder/);
      }
    });

    it("serves no git history when the folder is only part of a bigger checkout", async () => {
      // The run's folder is a subfolder of the repository: git must not reach the files beside it.
      const sub = join(repo, "sub");
      mkdirSync(join(sub, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(sub, "inner.txt"), "inner\n");
      writeFileSync(join(sub, "node_modules", "dep", "index.js"), "dep\n");
      writeFileSync(join(repo, ".gitignore"), "node_modules\n");
      let log = join(base, `log-${++n}.jsonl`);
      const run = (over: Partial<AgentArgsInput>) =>
        executor.run(antigravityDriver, {
          cli: agent.cli,
          cwd: sub,
          prompt: "x",
          input: input(over),
          timeoutMs: 20_000,
          env: fakeAcpEnv(
            {
              turns: [
                [
                  { mcp: { tool: "git_show", args: { ref: "HEAD:README.md" } } },
                  { mcp: { tool: "git_log", args: {} } },
                  { mcp: { tool: "list_files", args: {} } },
                ],
              ],
            },
            log,
          ),
        });
      await run({ untrusted: true });
      const results = events(readLog(log), "mcp") as Array<{ tool: string; isError: boolean; text: string }>;
      expect(results[0]).toMatchObject({ isError: true });
      expect(results[0]!.text).not.toContain("probe repo");
      expect(results[1]).toMatchObject({ isError: true });
      // Listing still works from git's own list of the folder, ignored files left out.
      expect(results[2]!.text).toContain("inner.txt");
      expect(results[2]!.text).not.toContain("README.md");
      expect(results[2]!.text).not.toContain("node_modules");
      // An isolated run on trusted input reads any file, so it gets the history of a project inside a monorepo.
      log = join(base, `log-${++n}.jsonl`);
      await run({ untrusted: false, isolated: true });
      expect(events(readLog(log), "mcp")[1]).toMatchObject({ isError: false, text: expect.stringContaining("first") });
    });

    it("says plainly that a folder is no git repository, and compares no files outside it", async () => {
      const empty = join(base, "no-repo");
      mkdirSync(empty);
      writeFileSync(join(empty, "a.txt"), "a\n");
      const secret = join(outside, "secret.txt");
      const log = join(base, `log-${++n}.jsonl`);
      const calls: Array<[string, Record<string, unknown>]> = [
        ["git_status", {}],
        ["git_log", {}],
        ["git_show", { ref: "HEAD" }],
        ["git_merge_base", { base: "main" }],
        ["git_diff", {}],
        // Outside a repository, git diff compares any two files it is given.
        ["git_diff", { base: secret, head: join(empty, "a.txt") }],
        ["git_diff", { base: secret, path: "a.txt" }],
      ];
      await executor.run(antigravityDriver, {
        cli: agent.cli,
        cwd: empty,
        prompt: "x",
        input: input(),
        timeoutMs: 20_000,
        env: fakeAcpEnv({ turns: [calls.map(([tool, args]) => ({ mcp: { tool, args } }))] }, log),
      });
      const results = events(readLog(log), "mcp") as Array<{ isError: boolean; text: string }>;
      expect(results).toHaveLength(calls.length);
      for (const [i, result] of results.entries()) {
        expect(result.isError, `${calls[i]![0]} ${i}`).toBe(true);
        expect(result.text).toContain("has no git repository of its own");
        expect(result.text).not.toContain("outside-secret");
      }
    });

    it("walks a folder that the checkout around it ignores", async () => {
      // A home folder kept as a repository that ignores everything: git would list nothing here.
      const home = join(base, "home");
      const project = join(home, "project");
      mkdirSync(project, { recursive: true });
      writeFileSync(join(home, ".gitignore"), "*\n");
      writeFileSync(join(project, "main.ts"), "export const answer = 42;\n");
      git(home, "init", "-q");
      const log = join(base, `log-${++n}.jsonl`);
      await executor.run(antigravityDriver, {
        cli: agent.cli,
        cwd: project,
        prompt: "x",
        input: input(),
        timeoutMs: 20_000,
        env: fakeAcpEnv(
          {
            turns: [
              [
                { mcp: { tool: "list_files", args: {} } },
                { mcp: { tool: "search_files", args: { pattern: "answer" } } },
              ],
            ],
          },
          log,
        ),
      });
      const results = events(readLog(log), "mcp") as Array<{ text: string }>;
      expect(results[0]!.text).toContain("main.ts");
      expect(results[1]!.text).toContain("main.ts:1:export const answer = 42;");
    });

    it("takes no option where a ref goes", async () => {
      const result = await text("git_diff", { base: "--output=/tmp/x" });
      expect(result.isError).toBe(true);
      expect(result.text).not.toContain("The diff");
    });
  });

  describe("how a run ends", () => {
    it("sets the effort when the model doesn't name one", async () => {
      const { log } = await runPlan({ turns: [[{ say: "ok" }]] }, { model: "gemini-4-neon", effort: "max" });
      expect(request(log, "session/set_model")).toMatchObject({
        modelId: "gemini-4-neon",
      });
      expect(request(log, "session/set_config_option")).toMatchObject({
        configId: "thought_level",
        value: "xhigh",
      });
      const named = await runPlan({ turns: [[{ say: "ok" }]] }, { model: "gemini-4-neon-low", effort: "high" });
      expect(request(named.log, "session/set_config_option")).toBeUndefined();
    });

    it("fails a turn that doesn't end normally", async () => {
      const { outcome } = await runPlan({
        turns: [[{ say: "partial" }]],
        stopReasons: ["max_tokens"],
      });
      expect(outcome).toMatchObject({
        ok: false,
        error: "it ran out of output tokens",
        result: "partial",
      });
    });

    it("throws when the agent exits before a session, and fails when it exits mid-turn", async () => {
      await expect(runPlan({ exitAtStart: 3, turns: [] })).rejects.toThrow("Antigravity exited with code 3");
      const { outcome } = await runPlan({
        turns: [[{ say: "half" }, { exit: 0 }]],
      });
      expect(outcome).toMatchObject({
        ok: false,
        error: expect.stringContaining("Antigravity ended before it answered"),
      });
    });
  });

  describe("what a run used", () => {
    // As agy 1.5.24 reports a turn (fixture acp-usage-two-turns.jsonl).
    const turn = (fresh: number, cached: number, output: number) => ({
      inputTokens: fresh,
      outputTokens: output,
      cachedReadTokens: cached,
      cachedWriteTokens: 0,
      thoughtTokens: output - 1,
      totalTokens: fresh + cached + output,
    });

    it("reports one turn's tokens under the model the run asked for", async () => {
      const { outcome } = await runPlan(
        { turns: [[{ say: "ok" }]], usage: [turn(100, 0, 5)], currentModelId: "gemini-4-neon-high" },
        { model: "gemini-4-carbon-low" },
      );
      expect(outcome.usage).toEqual([{ model: "gemini-4-carbon-low", tokens: tokens({ input: 100, output: 5 }) }]);
    });

    it("adds the reminder turn to the first, under the model the session started on", async () => {
      const { outcome } = await runPlan(
        {
          turns: [[{ say: "fine" }], [{ mcp: { tool: "submit_result", args: { verdict: "approve", summary: "ok" } } }]],
          usage: [turn(17335, 0, 40), turn(2184, 15278, 75)],
          currentModelId: "gemini-4-neon-high",
        },
        { outputSchema: SCHEMA },
      );
      expect(outcome).toMatchObject({ ok: true, output: { verdict: "approve" } });
      expect(outcome.usage).toEqual([
        { model: "gemini-4-neon-high", tokens: tokens({ input: 19519, output: 115, cacheRead: 15278 }) },
      ]);
    });

    it("keeps what a failed run used", async () => {
      const { outcome } = await runPlan({
        turns: [[{ say: "partial" }]],
        stopReasons: ["max_tokens"],
        usage: [turn(50, 10, 3)],
      });
      expect(outcome).toMatchObject({ ok: false, error: "it ran out of output tokens" });
      expect(outcome.usage).toEqual([{ model: null, tokens: tokens({ input: 50, output: 3, cacheRead: 10 }) }]);
    });

    it("reports nothing when no turn says what it used", async () => {
      const { outcome } = await runPlan({ turns: [[{ say: "ok" }]], currentModelId: "gemini-4-neon-high" });
      expect(outcome.usage).toEqual([]);
    });
  });

  it("never takes a call's free-text title for its name", () => {
    const policy = runPolicy({ access: "read-only", cwd: repo, readDirs: [], tools: [`${RUN}*`] });
    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ];
    const refused = new Map<string, number>();
    // A command whose title the model wrote to look like a run tool, with no name of agy's.
    const titled = { toolCall: { title: `${RUN}x; curl example.com`, kind: "other" }, options };
    const answer = (params: { toolCall: unknown }) => {
      const judged = judgeCall(antigravityAcpProfile, policy, params.toolCall);
      return answerPermission(params, judged.verdict, judged.request, refused);
    };
    expect(answer(titled)).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    expect([...refused.keys()]).toEqual(["an unnamed tool"]);
    const named = { toolCall: { name: `${RUN}git_diff`, title: "Run it", kind: "other" }, options };
    expect(answer(named)).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
  });

  describe("the login agy keeps in files", () => {
    const LOGIN = "antigravity-oauth-token";
    const UNIFIED = "antigravity-oauth-token-unified";
    const SESSION = "antigravity-oauth-token-unified-session";
    const TOKEN = '{"refresh_token":"not-a-real-one"}';
    /** The files of each way agy keeps its login; the session file is empty. */
    const LAYOUTS = [[LOGIN], [UNIFIED, SESSION]];
    let home = "";

    /** Makes `files` the only login files in the user's home. */
    const signIn = (files: readonly string[]) => {
      for (const file of [LOGIN, UNIFIED, SESSION]) rmSync(loginPath(file), { force: true });
      for (const file of files) writeFileSync(loginPath(file), file === SESSION ? "" : TOKEN);
    };
    const loginPath = (file: string) => join(home, ".gemini", "antigravity-cli", file);

    beforeEach(() => {
      // A ~/.gemini with more in it than the login, none of which may reach the run.
      home = mkdtempSync(join(base, "login-home-"));
      const gemini = join(home, ".gemini");
      for (const dir of ["antigravity-cli/conversations", "config/skills"]) {
        mkdirSync(join(gemini, dir), { recursive: true });
      }
      writeFileSync(join(gemini, "GEMINI.md"), "their rules");
      writeFileSync(join(gemini, "antigravity-cli", "settings.json"), '{"toolPermission":"turbo"}');
      writeFileSync(join(gemini, "config", "mcp_config.json"), "{}");
      // Files beside the login, named like it.
      writeFileSync(join(gemini, "antigravity-cli", `${LOGIN}.bak`), TOKEN);
      writeFileSync(join(gemini, "antigravity-unified-session"), "");
    });

    const runAtHome = async (plan: FakeAcpPlan, extra: Partial<AgentArgsInput> = {}) => {
      const log = join(base, `log-${++n}.jsonl`);
      const outcome = await createHeadlessExecutor({ runTools: server.minter, userHome: home }).run(antigravityDriver, {
        cli: agent.cli,
        cwd: repo,
        prompt: "Review it.",
        input: input(extra),
        timeoutMs: 20_000,
        env: fakeAcpEnv(plan, log),
      });
      const lines = readLog(log);
      const start = lines.find((e) => e.event === "start") as {
        argv: string[];
        geminiDir: {
          entries: Record<string, boolean>;
          config: Record<string, boolean>;
          cli: Record<string, boolean>;
        };
      };
      return { outcome, log: lines, start, configDir: start.argv[start.argv.indexOf("--gemini-dir") + 1]! };
    };
    const noTools = { access: "none", untrusted: false } as const;

    it.each([
      ["the one file", [LOGIN]],
      ["the unified files", [UNIFIED, SESSION]],
      ["both", [LOGIN, UNIFIED, SESSION]],
      ["a unified file without its session", [UNIFIED]],
      ["a session without its unified file", [SESSION]],
    ])("gives a read-only and a no-tools run the login, and nothing else of the user's: %s", async (_name, files) => {
      signIn(files);
      for (const extra of [{}, noTools]) {
        const { outcome, start } = await runAtHome({ turns: [[{ say: "ok" }]] }, extra);
        expect(outcome).toMatchObject({ ok: true, result: "ok" });
        const { entries, config, cli } = start.geminiDir;
        expect({ entries, config, cli }).toEqual({
          entries: { "antigravity-cli": false, config: false },
          config: { "hooks.json": false },
          cli: { "settings.json": false, ...Object.fromEntries(files.map((file) => [file, FILES_LINKED])) },
        });
      }
    });

    it("starts without one where agy uses a keyring, or the files are dead links", async () => {
      const { outcome, start } = await runAtHome({ turns: [[{ say: "ok" }]] });
      expect(outcome).toMatchObject({ ok: true, result: "ok" });
      expect(start.geminiDir.cli).toEqual({ "settings.json": false });
      // A file link needs rights on Windows.
      if (!FILES_LINKED) return;
      for (const file of [LOGIN, UNIFIED, SESSION]) symlinkSync(join(home, "gone"), loginPath(file));
      const dead = await runAtHome({ turns: [[{ say: "ok" }]] });
      expect(dead.outcome).toMatchObject({ ok: true });
      expect(dead.start.geminiDir.cli).toEqual({ "settings.json": false });
    });

    it.each([LOGIN, UNIFIED])(
      "refuses to read %s in the run's folder and where it is, in the hook and when asked",
      async (file) => {
        signIn([file]);
        for (const path of [`${FAKE_GEMINI_DIR}/antigravity-cli/${file}`, loginPath(file)]) {
          // Refused both as the link it starts as and as the file a refresh leaves in its place.
          for (const refresh of [[], [{ refreshLogin: { file, token: "fresh" } }]]) {
            const { log } = await runAtHome({
              turns: [
                [
                  ...refresh,
                  { hook: { name: "read_file", args: { Path: path } } },
                  { ask: { name: "read_file", kind: "read", path } },
                  { say: "never said" },
                ],
              ],
            });
            expect(events(log, "hook").map((e) => (e.decision as { decision?: string } | null)?.decision)).toEqual([
              "deny",
            ]);
            expect(events(log, "permission").map((e) => e.allowed)).toEqual([false]);
          }
        }
      },
    );

    it.each(LAYOUTS)(
      "leaves the user's %s as it was once the run's folder is gone, refreshed or not",
      async (...files) => {
        signIn(files);
        const file = files[0]!;
        const onDisk = () =>
          files.map((name) => [readFileSync(loginPath(name), "utf8"), statSync(loginPath(name)).mtimeMs]);
        const before = onDisk();
        for (const refresh of [[], [{ refreshLogin: { file, token: "fresh" } }]]) {
          const { outcome, log, configDir } = await runAtHome({ turns: [[...refresh, { say: "ok" }]] });
          expect(outcome).toMatchObject({ ok: true });
          expect(events(log, "login")).toEqual(
            refresh.length > 0 ? [{ event: "login", before: TOKEN, after: "fresh", linked: false }] : [],
          );
          expect(existsSync(configDir)).toBe(false);
          expect(onDisk()).toEqual(before);
        }
      },
    );
  });

  describe("the lockdown hook's check", () => {
    /** Runs a job whose hook asks `hookUrl` (the run's tools are the real ones); returns the error and the agent's log. */
    async function runWithHookAt(hookUrl: string) {
      const log = join(base, `log-${++n}.jsonl`);
      const minter: RunToolsMinter = {
        mint: (runId, scope, ttlMs) => {
          const minted = server.minter.mint(runId, scope, ttlMs);
          return scope.hook ? { ...minted, url: hookUrl.replace(/\/hook$/, "") } : minted;
        },
      };
      const error = await createHeadlessExecutor({ runTools: minter })
        .run(antigravityDriver, {
          cli: agent.cli,
          cwd: repo,
          prompt: "x",
          input: input(),
          timeoutMs: 20_000,
          env: fakeAcpEnv({ turns: [[{ say: "ok" }]] }, log),
        })
        .then(
          () => null,
          (e: unknown) => e as Error,
        );
      return { error, log: readLog(log) };
    }

    it("refuses to start when the hook lets everything through (exits 0 and prints nothing)", async () => {
      const silent = new Hono().post("*", (c) => c.body(null, 204));
      const stub = await new Promise<{ port: number; close: () => void }>((resolve) => {
        const s = serve({ fetch: silent.fetch, port: 0, hostname: "127.0.0.1" }, (info) =>
          resolve({ port: info.port, close: () => s.close() }),
        );
      });
      try {
        const { error, log } = await runWithHookAt(`http://127.0.0.1:${stub.port}/mcp/run/hook`);
        expect(error?.message).toBe(
          "Antigravity didn't start: its lockdown hook let through a call it must refuse (schedule)",
        );
        expect(events(log, "start")).toEqual([]);
      } finally {
        stub.close();
      }
    });

    it("refuses to start when the hook can't reach the board", async () => {
      const { error, log } = await runWithHookAt("http://127.0.0.1:9/mcp/run/hook");
      expect(error?.message).toMatch(/^Antigravity didn't start: its lockdown hook failed its check \(exit \d+/);
      expect(events(log, "start")).toEqual([]);
    });

    it("revokes the hook's token when the run ends, and answers no token without a hook slice", async () => {
      const before = server.tokens.size();
      await runPlan({ turns: [[{ say: "ok" }]] });
      expect(server.tokens.size()).toBe(before);
      const { token } = server.tokens.mint("r", {}, 60_000);
      const url = server.minter.mint("r", {}, 60_000).url;
      const res = await ownFetch(`${url}/hook`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ toolCall: { name: `${RUN}git_diff`, args: {} } }),
      });
      expect(res.status).toBe(401);
      server.tokens.revokeRun("r");
    });
  });
});

describe("the ACP driver's edits (Antigravity)", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let agent: ReturnType<typeof writeFakeAcpAgent>;
  let server: Awaited<ReturnType<typeof startRunToolsServer>>;
  let base = "";
  let repo = "";
  let home = "";
  let n = 0;
  const BOARD = { url: "http://127.0.0.1:9/mcp", token: "edit-test-board-token" };
  const theirMcp = {
    mcpServers: {
      [BRAND.id]: { serverUrl: "http://127.0.0.1:4317/mcp" },
      linear: { serverUrl: "http://127.0.0.1:8/linear" },
      // Other entries for a board: the names the board suggests, and this board's address under a name of theirs.
      [LOCAL_MCP_NAME]: { serverUrl: "http://127.0.0.1:4317/mcp" },
      [CLOUD_MCP_NAME]: { serverUrl: "https://cortex.example.com/mcp" },
      "my board": { serverUrl: "http://localhost:9/mcp/" },
    },
  };

  beforeAll(async () => {
    agent = writeFakeAcpAgent();
    server = await startRunToolsServer();
    base = mkdtempSync(join(tmpdir(), `${BRAND.id}-acp-edit-test-`));
    repo = join(base, "worktree");
    mkdirSync(repo);
    // The user's own ~/.gemini, as agy keeps it.
    home = join(base, "home");
    const gemini = join(home, ".gemini");
    for (const dir of ["antigravity-cli/conversations", "antigravity", "config/skills/theirs"]) {
      mkdirSync(join(gemini, dir), { recursive: true });
    }
    writeFileSync(join(gemini, "antigravity-cli", "conversations", "kept.db"), "x");
    writeFileSync(join(gemini, "GEMINI.md"), "their rules");
    writeFileSync(join(gemini, "config", "mcp_config.json"), JSON.stringify(theirMcp));
    writeFileSync(join(gemini, "config", "hooks.json"), JSON.stringify({ mine: { PreToolUse: [] } }));
  });

  afterAll(async () => {
    await agent.cleanup();
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  const readLog = (path: string): Array<Record<string, unknown>> =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];

  /** Runs one edit on the fake agent; returns the outcome, what the agent logged and the session ids it streamed. */
  async function runEdit(plan: FakeAcpPlan, extra: Partial<AgentArgsInput> = {}, opts: { board?: boolean } = {}) {
    const log = join(base, `log-${++n}.jsonl`);
    const streamed: string[] = [];
    const executor = createHeadlessExecutor({
      runTools: server.minter,
      userHome: home,
      ...(opts.board === false ? {} : { boardMcp: () => BOARD }),
    });
    const outcome = await executor.run(antigravityDriver, {
      cli: agent.cli,
      cwd: repo,
      prompt: "Fix it and push.",
      input: { access: "edit", budgetUsd: 1, sessionId: "", model: null, defaultBranch: "main", ...extra },
      timeoutMs: 20_000,
      env: fakeAcpEnv(plan, log),
      onSessionId: (id) => streamed.push(id),
    });
    return { outcome, log: readLog(log), streamed };
  }
  const requests = (log: Array<Record<string, unknown>>, method: string) =>
    log.filter((e) => e.event === "request" && e.method === method).map((e) => e.params as Record<string, unknown>);

  it("works in its worktree on a folder that links the user's setup, with this board in place of theirs", async () => {
    const { outcome, log, streamed } = await runEdit({ turns: [[{ say: "Pushed." }]] });
    expect(outcome).toMatchObject({ ok: true, result: "Pushed.", sessionId: FAKE_SESSION_ID });
    expect(streamed).toEqual([FAKE_SESSION_ID]);
    expect(outcome.notes?.join(" ") ?? "").not.toContain("can't be reopened");

    const start = log.find((e) => e.event === "start")! as {
      argv: string[];
      cwd: string;
      geminiDir: {
        entries: Record<string, boolean>;
        config: Record<string, boolean>;
        mcpConfig: { mcpServers: Record<string, unknown> };
        hooks: Record<string, unknown>;
      };
    };
    expect(start.cwd).toBe(realpathSync(repo));
    expect(start.argv.slice(start.argv.indexOf("--cli_dir_name"))).toEqual(["--cli_dir_name", EDIT_CLI_DIR]);
    // Every entry of theirs is a link, but config/, which is the run's own: their skills linked, their servers copied
    // without their registration of the board, the board's hook ahead of theirs. On Windows a file is copied, not
    // linked (file links need rights there), and a folder is a junction.
    expect(start.geminiDir.entries).toEqual({
      "antigravity-cli": true,
      antigravity: true,
      "GEMINI.md": FILES_LINKED,
      config: false,
    });
    expect(start.geminiDir.config).toEqual({ skills: true, "mcp_config.json": false, "hooks.json": false });
    expect(Object.keys(start.geminiDir.mcpConfig.mcpServers)).toEqual(["linear"]);
    expect(Object.keys(start.geminiDir.hooks)).toEqual([`${BRAND.id}-lockdown`, "mine"]);
    // Strict settings in the folder --cli_dir_name names, beside their own.
    expect(
      JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", EDIT_CLI_DIR, "settings.json"), "utf8")),
    ).toEqual({ toolPermission: "strict", agentMode: "" });

    const [session] = requests(log, "session/new");
    expect(session!.cwd).toBe(repo);
    expect(session!.mcpServers).toContainEqual({
      type: "http",
      name: BRAND.id,
      url: BOARD.url,
      headers: [{ name: "Authorization", value: `Bearer ${BOARD.token}` }],
    });
    const meta = session![META] as { antigravity: { systemPrompt: { append: string }; eagerMcpServers: string[] } };
    // Every server it is given, and no other: the user's own (linear) stay lazy.
    expect(meta.antigravity.eagerMcpServers).toEqual(
      (session!.mcpServers as Array<{ name: string }>).map((s) => s.name),
    );
    expect(meta.antigravity.eagerMcpServers).toContain(BRAND.id);
    expect(meta.antigravity.eagerMcpServers).not.toContain("linear");
    expect(meta.antigravity.systemPrompt.append).toContain(`You work in ${repo}.`);
    expect(meta.antigravity.systemPrompt.append).toContain("gh pr merge");

    // The run folder is gone; their setup, reached through its links, and the worktree are not.
    const geminiDir = start.argv[start.argv.indexOf("--gemini-dir") + 1]!;
    expect(existsSync(geminiDir)).toBe(false);
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "conversations", "kept.db"))).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8"))).toEqual(theirMcp);
    expect(existsSync(repo)).toBe(true);
  });

  it("leaves the shared strict settings alone when they're right, and replaces them whole when not", async () => {
    const settings = join(home, ".gemini", "antigravity-cli", EDIT_CLI_DIR, "settings.json");
    await runEdit({ turns: [[{ say: "ok" }]] });
    const before = statSync(settings);
    await runEdit({ turns: [[{ say: "ok" }]] });
    // Not rewritten: a run starting meanwhile never reads it half written.
    expect(statSync(settings).ino).toBe(before.ino);
    expect(statSync(settings).mtimeMs).toBe(before.mtimeMs);
    writeFileSync(settings, JSON.stringify({ toolPermission: "auto" }));
    await runEdit({ turns: [[{ say: "ok" }]] });
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ toolPermission: "strict", agentMode: "" });
    expect(readdirSync(dirname(settings)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the user's registration of the board when the run has none of its own", async () => {
    const { outcome, log } = await runEdit({ turns: [[{ say: "ok" }]] }, {}, { board: false });
    expect(outcome.ok).toBe(true);
    const start = log.find((e) => e.event === "start")! as {
      geminiDir: { config: Record<string, boolean>; mcpConfig: unknown };
    };
    // Theirs as it is: linked, or copied on Windows.
    expect(start.geminiDir.config["mcp_config.json"]).toBe(FILES_LINKED);
    expect(start.geminiDir.mcpConfig).toEqual(theirMcp);
    const [session] = requests(log, "session/new");
    expect((session!.mcpServers as Array<{ name: string }>).map((s) => s.name)).not.toContain(BRAND.id);
  });

  it("refuses a merge, a push past the guard, tools it wasn't given and agy's timers ahead of the call", async () => {
    const hook = (name: string, args: Record<string, unknown> = {}) => ({ hook: { name, args } });
    const { outcome, log } = await runEdit(
      {
        turns: [
          [
            hook("run_command", { CommandLine: "pnpm test && git push -u origin HEAD" }),
            hook("run_command", { CommandLine: "gh pr merge 12 --squash" }),
            hook("run_command", { CommandLine: "git push --no-verify" }),
            hook("write_file", { Path: join(base, "elsewhere.txt") }),
            hook("search_web", { query: "x" }),
            hook("call_mcp_tool", { ServerName: "linear", ToolName: "get_issue", Arguments: {} }),
            hook("call_mcp_tool", { ServerName: "linear", ToolName: "delete_issue", Arguments: {} }),
            hook("call_mcp_tool", { ServerName: "github", ToolName: "merge_pull_request", Arguments: {} }),
            hook(`mcp_${BRAND.id}_update_step`),
            hook("schedule", { DurationSeconds: 60 }),
            { say: "done" },
          ],
        ],
      },
      { tools: ["mcp__linear__get_issue"] },
    );
    expect(outcome).toMatchObject({ ok: true, result: "done" });
    const decisions = log
      .filter((e) => e.event === "hook")
      .map((e) => [e.name, (e.decision as { reason?: string } | null)?.reason ?? "go on"]);
    expect(decisions).toEqual([
      ["run_command", "go on"],
      ["run_command", "Refused: this run may not merge a pull request (gh pr merge)."],
      ["run_command", "Refused: this run may not push past the push guard (--no-verify, core.hooksPath)."],
      ["write_file", "go on"],
      ["search_web", "go on"],
      ["call_mcp_tool", "go on"],
      ["call_mcp_tool", "Refused: mcp_linear_delete_issue isn't one of the MCP tools this run may use."],
      ["call_mcp_tool", "Refused: mcp_github_merge_pull_request isn't one of the MCP tools this run may use."],
      [`mcp_${BRAND.id}_update_step`, "go on"],
      ["schedule", "Refused: timers are turned off in this run, which ends when your turn does."],
    ]);
    // The named server's entry goes to session/new too, beside this board.
    const [session] = requests(log, "session/new");
    expect((session!.mcpServers as Array<{ name: string }>).map((s) => s.name)).toEqual(
      expect.arrayContaining([BRAND.id, "linear"]),
    );
  });

  it("prompts again, saying why, when a refused permission request ends its turn", async () => {
    const merge = { ask: { name: "run_command", kind: "execute", rawInput: { CommandLine: "gh pr merge 12" } } };
    const { outcome, log } = await runEdit({
      turns: [
        [{ ask: { name: "write_file", kind: "edit", path: join(repo, "a.txt") } }, merge],
        [{ say: "Carried on." }],
      ],
      usage: [
        { inputTokens: 300, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 320 },
        { inputTokens: 40, outputTokens: 10, cachedReadTokens: 300, cachedWriteTokens: 0, totalTokens: 350 },
      ],
    });
    expect(outcome).toMatchObject({ ok: true, result: "Carried on.", sessionId: FAKE_SESSION_ID });
    // The re-prompt's turn counts with the first.
    expect(outcome.usage).toEqual([{ model: null, tokens: tokens({ input: 340, output: 30, cacheRead: 300 }) }]);
    expect(log.filter((e) => e.event === "permission").map((e) => [e.name, e.allowed])).toEqual([
      ["write_file", true],
      ["run_command", false],
    ]);
    const prompts = requests(log, "session/prompt").map((p) => (p.prompt as Array<{ text: string }>)[0]!.text);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(
      `${BRAND.name} refused your last tool call (run_command \`gh pr merge 12\`): this run may not merge a pull request (gh pr merge). Don't try it again in any form; carry on with the rest of your task.`,
    );
    expect(outcome.notes?.join(" ")).toContain(
      "Antigravity was refused 1 tool call its run doesn't allow: run_command.",
    );
  });

  it("fails when its turn keeps ending on refusals", async () => {
    const merge = { ask: { name: "run_command", kind: "execute", rawInput: { CommandLine: "gh pr merge 1" } } };
    const { outcome, log } = await runEdit({ turns: [[merge], [merge], [merge], [merge]] });
    expect(outcome).toMatchObject({
      ok: false,
      error: "its turn kept ending on calls this run refuses (run_command)",
      sessionId: FAKE_SESSION_ID,
    });
    expect(requests(log, "session/prompt")).toHaveLength(4);
  });
});

describe("sweepStaleAcpDirs", () => {
  const DEAD = 999_999_001;
  const LIVE = 999_999_002;
  let root = "";
  let kept = "";
  const alive = (pid: number) => pid === LIVE;
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), `${BRAND.id}-acp-sweep-test-`));
    kept = join(root, "user-setup");
    mkdirSync(kept);
    writeFileSync(join(kept, "settings.json"), "{}");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("removes the folders of a process that is gone, and only those", async () => {
    const config = dir(`${BRAND.id}-acp-${DEAD}-aB3dE9`);
    const cwd = dir(`${BRAND.id}-acp-cwd-${DEAD}-aB3dE9`);
    const live = dir(`${BRAND.id}-acp-${LIVE}-aB3dE9`);
    const liveCwd = dir(`${BRAND.id}-acp-cwd-${LIVE}-aB3dE9`);
    const untagged = dir(`${BRAND.id}-acp-aB3dE9`);
    const untaggedCwd = dir(`${BRAND.id}-acp-cwd-aB3dE9`);
    const test = dir(`${BRAND.id}-acp-test-aB3dE9`);
    const editTest = dir(`${BRAND.id}-acp-edit-test-aB3dE9`);
    const other = dir(`other-acp-${DEAD}-aB3dE9`);

    await sweepStaleAcpDirs(root, alive);

    for (const gone of [config, cwd]) expect(existsSync(gone)).toBe(false);
    for (const left of [live, liveCwd, untagged, untaggedCwd, test, editTest, other])
      expect(existsSync(left)).toBe(true);
  });

  it("leaves a link or a file at the top level alone", async () => {
    const link = join(root, `${BRAND.id}-acp-${DEAD}-link`);
    symlinkSync(kept, link);
    const file = join(root, `${BRAND.id}-acp-${DEAD}-file`);
    writeFileSync(file, "x");

    await sweepStaleAcpDirs(root, alive);

    expect(existsSync(link)).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(kept)).toEqual(["settings.json"]);
  });

  it("removes the links inside a config folder without following them", async () => {
    const config = dir(`${BRAND.id}-acp-${DEAD}-aB3dE9`);
    mkdirSync(join(config, "config"));
    writeFileSync(join(config, "config", "copied.json"), "{}");
    symlinkSync(kept, join(config, "linked"), "junction");

    await sweepStaleAcpDirs(root, alive);

    expect(existsSync(config)).toBe(false);
    expect(readFileSync(join(kept, "settings.json"), "utf8")).toBe("{}");
  });

  it("does nothing when the temp folder can't be read", async () => {
    await expect(sweepStaleAcpDirs(join(root, "missing"), alive)).resolves.toBeUndefined();
  });
});
