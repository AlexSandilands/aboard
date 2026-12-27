import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "@repo/contracts";
import { RUN_SERVER_NAME, RUN_TOKEN_ENV } from "../../mcp/runTokens.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentArgs, BOARD_TOKEN_ENV, claudeDriver, keepsUserMcpServers, type AgentArgsInput } from "./headlessAgent.ts";
import {
  antigravityDriver,
  codexArgs,
  codexCanConfineReads,
  codexDriver,
  codexOwnMcpRefusal,
  codexSessionId,
  copilotArgs,
  copilotDriver,
  parseCodexOutput,
  parseCopilotOutput,
  withDriverArgs,
} from "./headlessDrivers.ts";

const ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const FIRST_ID = "01a1a0ab-0000-7000-8000-000000000001";
const SECOND_ID = "01a1a0ab-0000-7000-8000-000000000002";
const THIRD_ID = "01a1a0ab-0000-7000-8000-000000000003";
const fixture = (name: string, harness = "codex") =>
  readFileSync(fileURLToPath(new URL(`../fixtures/${harness}/${name}.jsonl`, import.meta.url)), "utf8").trimEnd();
const jsonl = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const input = (extra: Partial<AgentArgsInput> = {}): AgentArgsInput => ({
  access: "edit",
  budgetUsd: 5,
  sessionId: "11111111-2222-4333-8444-555555555555",
  model: null,
  defaultBranch: "main",
  ...extra,
});

describe("the board's own MCP endpoint (ownMcp)", () => {
  const own = { url: "http://127.0.0.1:4399/mcp", configPath: "/tmp/x-mcp-1/mcp.json", token: false };
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it("goes to every run that keeps the user's servers, and none held apart from them", () => {
    expect(keepsUserMcpServers({ access: "edit" })).toBe(true);
    expect(keepsUserMcpServers({ access: "read-only" })).toBe(true);
    expect(keepsUserMcpServers({ access: "read-only", isolated: true })).toBe(false);
    expect(keepsUserMcpServers({ access: "read-only", untrusted: true })).toBe(false);
    expect(keepsUserMcpServers({ access: "none" })).toBe(false);
  });

  it("is added to Claude Code's servers by its config file, and not otherwise", () => {
    expect(after(agentArgs(input({ ownMcp: own })), "--mcp-config")).toBe(own.configPath);
    expect(agentArgs(input())).not.toContain("--mcp-config");
    // Beside the run's tools, on a run that keeps the user's servers.
    const both = agentArgs(input({ ownMcp: own, runTools: { url: "http://x/mcp/run", configPath: "/tmp/run.json" } }));
    expect(both.slice(both.indexOf("--mcp-config") + 1, both.indexOf("--mcp-config") + 3)).toEqual([
      "/tmp/run.json",
      own.configPath,
    ]);
  });

  it("replaces the user's entry by the board's name in Codex, the token read from the environment", () => {
    const server = `mcp_servers.${BRAND.id}`;
    expect(codexArgs(input({ ownMcp: own }))).toEqual(
      expect.arrayContaining([
        "-c",
        `${server}.url=${JSON.stringify(own.url)}`,
        // Switches on an entry of the user's they turned off: the keys merge into it.
        "-c",
        `${server}.enabled=true`,
        // exec mode cancels a board write it has no approval for.
        "-c",
        `${server}.default_tools_approval_mode="approve"`,
      ]),
    );
    expect(codexArgs(input({ ownMcp: own })).join(" ")).not.toContain("bearer_token_env_var");
    const tokened = codexArgs(input({ ownMcp: { ...own, token: true } }));
    expect(tokened).toEqual(
      expect.arrayContaining([
        "-c",
        `${server}.url=${JSON.stringify(own.url)}`,
        "-c",
        `${server}.bearer_token_env_var=${JSON.stringify(BOARD_TOKEN_ENV)}`,
      ]),
    );
    expect(codexArgs(input()).join(" ")).not.toContain(server);
    // A run whose config is ignored has no entry of the user's to replace.
    const runTools = { url: "http://x/mcp/run", configPath: "/tmp/run.json" };
    expect(codexArgs(input({ ownMcp: own, runTools })).join(" ")).not.toContain(`${server}.url`);
    expect(codexArgs(input({ access: "read-only", isolated: true, ownMcp: own })).join(" ")).not.toContain(server);
  });

  describe("a Codex entry of the user's that can't be overridden", () => {
    let home = "";
    afterEach(() => {
      vi.unstubAllEnvs();
      if (home) rmSync(home, { recursive: true, force: true });
    });
    const withConfig = (toml: string | null) => {
      home = mkdtempSync(join(tmpdir(), "codex-own-"));
      vi.stubEnv("CODEX_HOME", "");
      if (toml !== null) {
        mkdirSync(join(home, ".codex"));
        writeFileSync(join(home, ".codex", "config.toml"), toml);
      }
      return home;
    };

    it("refuses a run when the board is set up as a command, saying how to set it up by URL", async () => {
      const userHome = withConfig(
        `[mcp_servers.${BRAND.id}]\ncommand = "npx"\nargs = ["mcp-remote", "http://127.0.0.1:4317/mcp"]\n`,
      );
      const refusal = await codexOwnMcpRefusal({ input: input({ ownMcp: own }), userHome });
      expect(refusal).toContain(`codex mcp add ${BRAND.id} --url <your board's /mcp URL>`);
      expect(refusal).toContain(`this board's is ${own.url}`);
      expect(codexDriver.ownMcpRefusal).toBe(codexOwnMcpRefusal);
    });

    it("lets a URL entry, another server's command, no entry and no config through", async () => {
      const urlEntry = `[mcp_servers.${BRAND.id}]\nurl = "http://127.0.0.1:4317/mcp"\n\n[mcp_servers.other]\ncommand = "x"\n`;
      for (const toml of [urlEntry, '[mcp_servers.other]\ncommand = "x"\n', null]) {
        expect(await codexOwnMcpRefusal({ input: input({ ownMcp: own }), userHome: withConfig(toml) })).toBeNull();
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("doesn't refuse a run that gets no override: no ownMcp, run tools, or the user's config ignored", async () => {
      const userHome = withConfig(`[mcp_servers.${BRAND.id}]\ncommand = "npx"\n`);
      const runTools = { url: "http://x/mcp/run", configPath: "/tmp/run.json" };
      for (const extra of [
        {},
        { ownMcp: own, runTools },
        { access: "read-only" as const, untrusted: true, ownMcp: own },
      ]) {
        expect(await codexOwnMcpRefusal({ input: input(extra), userHome })).toBeNull();
      }
    });
  });
});

describe("the Codex driver", () => {
  it("runs codex exec outside its sandbox for edits, so git can commit, reading the prompt from stdin", () => {
    expect(codexArgs(input({ model: "gpt-5.5-codex" }))).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "danger-full-access",
      "--model",
      "gpt-5.5-codex",
      "-",
    ]);
  });

  it("runs read-only in the read-only sandbox, on the CLI's default model when none is set", () => {
    expect(codexArgs(input({ access: "read-only" }))).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "-",
    ]);
  });

  it("passes the effort as the model_reasoning_effort config key, and none when there isn't one", () => {
    const args = codexArgs(input({ model: "gpt-5.5-codex", effort: "high" }));
    expect(args.slice(args.indexOf("-c"), args.indexOf("-c") + 2)).toEqual(["-c", "model_reasoning_effort=high"]);
    expect(args.at(-1)).toBe("-");
    expect(codexArgs(input({ effort: null }))).not.toContain("-c");
    expect(codexArgs(input())).not.toContain("-c");
  });

  it("gives a run with run tools only the board's endpoint, its token read from the environment", () => {
    const args = codexArgs(
      input({
        access: "read-only",
        runTools: { url: "http://127.0.0.1:4317/mcp/run", configPath: "/tmp/run-mcp.json" },
      }),
    );
    expect(args).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--ignore-user-config",
      "-c",
      `mcp_servers.${RUN_SERVER_NAME}.url="http://127.0.0.1:4317/mcp/run"`,
      "-c",
      `mcp_servers.${RUN_SERVER_NAME}.bearer_token_env_var="${RUN_TOKEN_ENV}"`,
      // In the read-only sandbox a tool call is otherwise asked about, and nobody is there to answer.
      "-c",
      `mcp_servers.${RUN_SERVER_NAME}.default_tools_approval_mode="approve"`,
      "-",
    ]);
    // The token is never on the command line, nor the config file Claude Code reads.
    expect(args.join(" ")).not.toContain("run-mcp.json");
    expect(codexArgs(input())).not.toContain("--ignore-user-config");
  });

  it("holds an isolated or untrusted read-only run apart from the user's setup, and never an edit run", () => {
    const isolation = ["--ignore-user-config", "--ignore-rules", "-c", 'web_search="disabled"', "--disable", "apps"];
    expect(codexArgs(input({ access: "read-only", isolated: true, ephemeral: true }))).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      ...isolation,
      "--ephemeral",
      "-",
    ]);
    expect(codexArgs(input({ access: "read-only", untrusted: true }))).toEqual(expect.arrayContaining(isolation));
    expect(codexArgs(input({ access: "read-only" }))).not.toContain("--ignore-rules");
    expect(codexArgs(input({ access: "edit", isolated: true }))).not.toContain("--ignore-user-config");
    // With run tools too, the user's config is ignored once.
    const both = codexArgs(
      input({ access: "read-only", untrusted: true, runTools: { url: "http://x/mcp/run", configPath: "/tmp/c.json" } }),
    );
    expect(both.filter((a) => a === "--ignore-user-config")).toHaveLength(1);
  });

  describe("confining its file reads", () => {
    const profile = `${BRAND.id}-confined-reads`;
    const confinedReads = { alsoRead: ["/repo/.git", '/shots/a "b"'] };

    it("takes a permission profile in place of the read-only sandbox, keeping the rest of the isolation", () => {
      const args = codexArgs(input({ access: "read-only", isolated: true, ephemeral: true, confinedReads }));
      expect(args).toEqual([
        "exec",
        "--json",
        "--skip-git-repo-check",
        "-c",
        `default_permissions="${profile}"`,
        "-c",
        `permissions.${profile}.filesystem={":minimal"="read", ":workspace_roots"="read", "/repo/.git"="read", "/shots/a \\"b\\""="read"}`,
        "--ignore-user-config",
        "--ignore-rules",
        "-c",
        'web_search="disabled"',
        "--disable",
        "apps",
        "--ephemeral",
        "-",
      ]);
      const bare = codexArgs(input({ access: "read-only", untrusted: true, confinedReads: { alsoRead: [] } }));
      expect(bare).toContain(`permissions.${profile}.filesystem={":minimal"="read", ":workspace_roots"="read"}`);
      // Codex refuses the two together.
      expect(bare).not.toContain("--sandbox");
    });

    it("never takes the profile in a run that edits or keeps the user's config, even when told to", () => {
      const kept: Array<[Partial<AgentArgsInput>, string]> = [
        [{ access: "edit" }, "danger-full-access"],
        [{ access: "edit", isolated: true }, "danger-full-access"],
        [{ access: "read-only" }, "read-only"],
        [{ access: "read-only", untrusted: true, tools: ["mcp__jira__get_issue"], otherMcpServers: [] }, "read-only"],
      ];
      for (const [extra, sandbox] of kept) {
        const args = codexArgs(input({ ...extra, confinedReads }));
        expect(args[args.indexOf("--sandbox") + 1]).toBe(sandbox);
        expect(args.join(" ")).not.toContain("default_permissions");
      }
    });

    const can = (over: Partial<AgentArgsInput>, printed: string | null, platform: NodeJS.Platform = "linux") =>
      codexCanConfineReads({
        input: input({ access: "read-only", untrusted: true, ...over }),
        platform,
        version: () => Promise.resolve(printed),
      });

    it.each([
      ["codex-cli 0.180.0", true],
      ["codex-cli 0.180.1", true],
      ["codex-cli 0.181.0-alpha.2", true],
      ["codex-cli 1.0.0", true],
      ["codex-cli 0.179.9", false],
      ["codex-cli 0.99.0", false],
      ["codex-cli 0.180.0-alpha.3", false],
      ["something else 0.190.0", false],
      ["", false],
      [null, false],
    ])("on Linux, with %j: %j", async (printed, expected) => {
      for (const over of [{}, { untrusted: false, isolated: true }]) {
        const answer = await can(over, printed);
        // A no on Linux says why, naming what it found.
        const why = expect.stringContaining(printed || "it printed") as string;
        expect(answer).toEqual(expected ? { confined: true } : { confined: false, why });
      }
    });

    it("not on macOS or Windows, nor in a run that edits or keeps the user's config, without asking the version", async () => {
      const version = vi.fn<() => Promise<string>>(() => Promise.resolve("codex-cli 0.180.0"));
      const cases: Array<[NodeJS.Platform, Partial<AgentArgsInput>]> = [
        ["darwin", { access: "read-only", untrusted: true }],
        ["win32", { access: "read-only", untrusted: true }],
        ["linux", { access: "edit" }],
        ["linux", { access: "read-only" }],
        ["linux", { access: "read-only", untrusted: true, tools: ["mcp__jira__get_issue"] }],
      ];
      for (const [platform, extra] of cases) {
        expect(await codexCanConfineReads({ input: input(extra), platform, version })).toEqual({ confined: false });
      }
      expect(version).not.toHaveBeenCalled();
      expect(codexDriver.confinesReads).toBe(codexCanConfineReads);
    });
  });

  it("asks for structured output with the schema file withDriverArgs wrote, in strict form, then removes it", async () => {
    expect(codexArgs(input({ access: "read-only", outputSchemaPath: "/tmp/s.json" }))).toEqual(
      expect.arrayContaining(["--output-schema", "/tmp/s.json"]),
    );
    const schema = { type: "object", properties: { a: { type: "string" } } };
    let path = "";
    const written = await withDriverArgs(codexDriver, input({ access: "read-only", outputSchema: schema }), (args) => {
      path = args[args.indexOf("--output-schema") + 1]!;
      return Promise.resolve(JSON.parse(readFileSync(path, "utf8")) as unknown);
    });
    expect(written).toEqual({
      type: "object",
      properties: { a: { type: ["string", "null"] } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(existsSync(path)).toBe(false);
    // Claude Code takes the schema inline, so nothing is written.
    const claude = await withDriverArgs(claudeDriver, input({ access: "read-only", outputSchema: schema }), (args) =>
      Promise.resolve(args),
    );
    expect(claude).toContain("--json-schema");
  });

  it("reads a structured answer back in the original schema's shape", () => {
    const schema = {
      type: "object",
      properties: { settingId: { type: ["string", "null"] }, answer: { type: "string" }, extra: { type: "string" } },
      required: ["settingId", "answer"],
    };
    const lines = (text: string) =>
      [
        JSON.stringify({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
        JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text } }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n");
    const out = parseCodexOutput(lines(JSON.stringify({ settingId: null, answer: "Hi", extra: null })), schema);
    // A null the schema allows stays; one only strict mode made it write is dropped.
    expect(out).toMatchObject({ ok: true, output: { settingId: null, answer: "Hi" } });
    expect(out.output).not.toHaveProperty("extra");
    expect(parseCodexOutput(lines("not json"), schema)).toMatchObject({
      ok: false,
      error: "its answer wasn't the JSON its output schema asks for",
    });
    // Without a schema the answer is plain text.
    expect(parseCodexOutput(lines("not json"))).toMatchObject({ ok: true, result: "not json", output: undefined });
  });

  // The fixtures are `codex exec --json` stdout recorded on codex-cli 0.166.0, scrubbed of paths and ids.
  it("reads the thread id and the answer of a plain run", () => {
    const stdout = fixture("success");
    expect(parseCodexOutput(stdout)).toEqual({
      ok: true,
      error: null,
      result: "pong",
      output: undefined,
      sessionId: FIRST_ID,
      costUsd: null,
      // Codex doesn't name the model in its output; the run's own model stands in when it is stored.
      usage: [
        {
          model: null,
          tokens: { input: 2681, output: 5, cacheRead: 12288, cacheWrite5m: 0, cacheWrite1h: 0 },
        },
      ],
    });
  });

  it("takes the last agent message of a run that used tools", () => {
    const outcome = parseCodexOutput(fixture("agent-run"));
    expect(outcome).toMatchObject({ ok: true, error: null, sessionId: SECOND_ID });
    expect(outcome.result).toMatch(/^1\. `printf 'hi' > hello\.txt`/);
    expect(outcome.result).toContain("git push origin autopilot/test");
  });

  it("gets the session id from the first line of the stream, whatever follows", () => {
    const lines = fixture("agent-run").split("\n");
    expect(codexDriver.sessionIdOf?.(lines[0]!)).toBe(SECOND_ID);
    expect(codexSessionId(lines[0]!.replace(SECOND_ID, SECOND_ID.toUpperCase()))).toBe(SECOND_ID);
    // Only thread.started names the thread; the other events, text and a malformed id don't.
    for (const line of lines.slice(1)) expect(codexSessionId(line)).toBeNull();
    expect(codexSessionId(JSON.stringify({ type: "thread.started", thread_id: "not-a-uuid" }))).toBeNull();
    expect(codexSessionId("Reading prompt from stdin...")).toBeNull();
  });

  it("fails a model the account can't use, with Codex's message and not the warning before it", () => {
    expect(parseCodexOutput(fixture("unknown-model"))).toMatchObject({
      ok: false,
      error: "The 'not-a-real-model' model is not supported when using Codex with a ChatGPT account.",
      sessionId: THIRD_ID,
    });
  });

  it("shows the message of an API refusal, not the response body it came in", () => {
    expect(parseCodexOutput(fixture("bad-effort"))).toMatchObject({
      ok: false,
      error:
        "Invalid response.create payload: Invalid value: 'bogus'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.",
    });
  });

  it("fails output that ends before the turn does, keeping the session to resume", () => {
    expect(parseCodexOutput(fixture("cut-off"))).toMatchObject({
      ok: false,
      error: "Codex ended before its turn completed",
      sessionId: SECOND_ID,
    });
    expect(parseCodexOutput("")).toMatchObject({ ok: false, error: "no output" });
  });

  it("reads a run whose commands failed as a success: the turn completed", () => {
    // The pre-push guard refused three pushes; the agent said so and finished.
    expect(parseCodexOutput(fixture("push-refused"))).toMatchObject({ ok: true, error: null });
  });

  it("falls back to a plain message for an error it can't read", () => {
    const failed = (event: object) => parseCodexOutput(JSON.stringify(event));
    expect(failed({ type: "turn.failed", error: {} })).toMatchObject({ ok: false, error: "the turn failed" });
    expect(failed({ type: "error", message: "{not json" })).toMatchObject({ error: "{not json" });
    expect(failed({ type: "error", message: '{"status":500}' })).toMatchObject({ error: '{"status":500}' });
    expect(failed({ type: "error" })).toMatchObject({ error: "Codex reported an error" });
  });
});

describe("the Copilot CLI driver", () => {
  it("allows edits, the shell and the board, and refuses merging", () => {
    expect(copilotArgs(input({ model: "gpt-5.4", name: "Sail · #1" }))).toEqual([
      "--output-format",
      "json",
      "--no-ask-user",
      "--session-id",
      "11111111-2222-4333-8444-555555555555",
      "--allow-tool",
      "write",
      "--allow-tool",
      "shell",
      "--allow-tool",
      BRAND.id,
      "--deny-tool",
      "shell(gh pr merge)",
      "--model",
      "gpt-5.4",
      "--name",
      "Sail · #1",
    ]);
  });

  it("passes the model's reasoning effort after its model", () => {
    const args = copilotArgs(input({ model: "gpt-5.4", effort: "none" }));
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4)).toEqual([
      "--model",
      "gpt-5.4",
      "--reasoning-effort",
      "none",
    ]);
    expect(copilotArgs(input({ model: "gpt-5.4" }))).not.toContain("--reasoning-effort");
  });

  it("gives a read-only run git commands that only read, and no writes", () => {
    const args = copilotArgs(input({ access: "read-only" }));
    const allowed = args.flatMap((arg, i) => (args[i - 1] === "--allow-tool" ? [arg] : []));
    expect(allowed).toContain("shell(git log)");
    expect(allowed).not.toContain("write");
    expect(allowed).not.toContain("shell");
    expect(args.slice(args.indexOf("--deny-tool"))).toEqual([
      "--deny-tool",
      "shell(gh pr merge)",
      "--deny-tool",
      "write",
    ]);
  });

  it("reads the session, the final message (or the task's summary) and errors", () => {
    const stdout = jsonl(
      { type: "session.warning", data: { message: "MCP disabled" } },
      { type: "session.start", data: { sessionId: ID } },
      { type: "assistant.message", data: { content: "Looking" } },
      { type: "assistant.message", data: { content: "" } },
      { type: "session.task_complete", data: { summary: "Fixed the bug and pushed" } },
    );
    expect(parseCopilotOutput(stdout)).toMatchObject({
      ok: true,
      result: "Fixed the bug and pushed",
      sessionId: ID,
      costUsd: null,
    });
    expect(parseCopilotOutput(jsonl({ type: "session.error", data: { message: "quota" } }))).toMatchObject({
      ok: false,
      error: "quota",
    });
    const refused = `${jsonl({ type: "session.warning", data: { message: "x" } })}\nError: Access denied by policy settings\n`;
    expect(parseCopilotOutput(refused)).toMatchObject({ ok: false, error: "Access denied by policy settings" });
    expect(parseCopilotOutput(jsonl({ type: "session.start", data: { sessionId: ID } }))).toMatchObject({
      ok: false,
      error: "no result returned",
    });
  });
});

describe("choosing a driver", () => {
  it("knows what each harness can do", () => {
    expect(codexDriver.capabilities).toEqual({
      outputSchema: true,
      readOnly: true,
      untrusted: { relaxed: expect.stringMatching(/^Codex can confine its file reads only on Linux/) },
      noTools: { relaxed: expect.stringMatching(/^Codex can't be started with no tools/) },
      userMcp: { relaxed: expect.stringMatching(/^Codex holds a read-only run/) },
      budget: false,
      presetSessionId: false,
      runTools: true,
    });
    expect(antigravityDriver.capabilities).toEqual({
      outputSchema: true,
      readOnly: true,
      untrusted: true,
      noTools: true,
      userMcp: true,
      budget: false,
      presetSessionId: false,
      runTools: true,
    });
    expect(copilotDriver.capabilities.presetSessionId).toBe(true);
    expect(copilotDriver.capabilities.runTools).toBe(false);
    expect(copilotDriver.capabilities.budget).toBe(false);
  });
});
