import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "@repo/contracts";
import { RUN_SERVER_NAME, RUN_TOKEN_ENV } from "../../mcp/runTokens.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forRun } from "../../config.ts";
import { BOARD_TOKEN_ENV, keepsUserMcpServers, type AgentArgsInput } from "./headlessAgent.ts";
import { codexArgs, codexDriver, codexOwnMcpRefusal, copilotArgs, parseCodexOutput } from "./headlessDrivers.ts";

const fixture = (name: string, harness = "codex") =>
  readFileSync(fileURLToPath(new URL(`../fixtures/${harness}/${name}.jsonl`, import.meta.url)), "utf8").trimEnd();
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

  it("goes to every run that keeps the user's servers, and none held apart from them", () => {
    expect(keepsUserMcpServers({ access: "edit" })).toBe(true);
    expect(keepsUserMcpServers({ access: "read-only" })).toBe(true);
    expect(keepsUserMcpServers({ access: "read-only", isolated: true })).toBe(false);
    expect(keepsUserMcpServers({ access: "read-only", untrusted: true })).toBe(false);
    expect(keepsUserMcpServers({ access: "none" })).toBe(false);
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
      // The address to register is the plain one, not a run's.
      const marked = { ...own, url: forRun(own.url) };
      const refusal = await codexOwnMcpRefusal({ input: input({ ownMcp: marked }), userHome });
      expect(refusal).toContain(`codex mcp add ${BRAND.id} --url <your board's /mcp URL>`);
      expect(refusal).toContain(`this board's is ${own.url})`);
      expect(codexDriver.ownMcpRefusal).toBe(codexOwnMcpRefusal);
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

  it("shows the message of an API refusal, not the response body it came in", () => {
    expect(parseCodexOutput(fixture("bad-effort"))).toMatchObject({
      ok: false,
      error:
        "Invalid response.create payload: Invalid value: 'bogus'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.",
    });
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
});
