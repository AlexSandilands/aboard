import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, CLOUD_MCP_NAME, LOCAL_MCP_NAME, RUN_MCP_NAME } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentArgs, claudeDriver, type AgentArgsInput } from "./agents/headlessAgent.ts";
import { codexArgs, codexDriver } from "./agents/headlessDrivers.ts";
import { ownMcpArgs } from "./remoteTerminal.ts";
import { otherBoardNames, otherBoardsIn } from "./agents/userMcp.ts";

// A run or session the board starts has exactly one board: its own server under RUN_MCP_NAME, with the user's other
// entries for a board switched off (docs/features/mcp.md#connector-names). Antigravity's is in acp/driver.test.ts.

const BOARD_URL = "http://127.0.0.1:4317/mcp";
const entry = (name: string, url: string | null) => ({ name, url });

describe("the user's other entries for a board", () => {
  it("with both names registered, switches off the new one and leaves the old, which the run's own replaces", () => {
    expect(otherBoardNames([entry(RUN_MCP_NAME, BOARD_URL), entry(LOCAL_MCP_NAME, BOARD_URL)], BOARD_URL)).toEqual([
      LOCAL_MCP_NAME,
    ]);
  });

  it("with only the old name registered, switches off nothing", () => {
    expect(
      otherBoardNames([entry(RUN_MCP_NAME, BOARD_URL), entry("linear", "https://mcp.linear.app")], BOARD_URL),
    ).toEqual([]);
  });

  it("finds this board under a name of the user's, and the suggested names wherever they point", () => {
    expect(
      otherBoardNames(
        [
          entry("my board", "http://localhost:4317/mcp/"),
          entry(CLOUD_MCP_NAME, "https://cortex.example.com/mcp"),
          entry(LOCAL_MCP_NAME, "http://127.0.0.1:5999/mcp"),
          entry("linear", "https://mcp.linear.app"),
          entry("stdio", null),
        ],
        BOARD_URL,
      ),
    ).toEqual(["my board", CLOUD_MCP_NAME, LOCAL_MCP_NAME]);
  });
});

describe("a run for each provider", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), `${BRAND.id}-one-board-`));
    vi.stubEnv("CODEX_HOME", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const base: AgentArgsInput = {
    access: "edit",
    budgetUsd: 1,
    sessionId: "11111111-2222-4333-8444-555555555555",
    model: null,
    defaultBranch: "main",
  };
  const own = { url: BOARD_URL, configPath: "/tmp/own.json", token: false };

  it("Claude Code: takes away the tools of the user's other entries, from their config and the folder's", async () => {
    const cwd = join(home, "repo");
    mkdirSync(cwd);
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { [RUN_MCP_NAME]: { url: BOARD_URL }, [LOCAL_MCP_NAME]: { url: BOARD_URL } },
        projects: { [cwd]: { mcpServers: { [CLOUD_MCP_NAME]: { url: "https://cortex.example.com/mcp" } } } },
      }),
    );
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { "team board": { url: BOARD_URL } } }));
    const hidden = await claudeDriver.otherBoards!({ userHome: home, cwd, url: BOARD_URL });
    expect(hidden).toEqual([LOCAL_MCP_NAME, CLOUD_MCP_NAME, "team board"]);

    const args = agentArgs({ ...base, ownMcp: { ...own, hidden } });
    const denied = args.slice(args.indexOf("--disallowedTools") + 1);
    expect(denied).toEqual(
      expect.arrayContaining([`mcp__${LOCAL_MCP_NAME}`, `mcp__${CLOUD_MCP_NAME}`, "mcp__team_board"]),
    );
    // The run's own board stays allowed.
    expect(denied).not.toContain(`mcp__${RUN_MCP_NAME}`);
    expect(args.slice(args.indexOf("--allowedTools") + 1)).toContain(`mcp__${RUN_MCP_NAME}`);
  });

  it("Codex: switches off the user's other entries in its config", async () => {
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        `[mcp_servers.${RUN_MCP_NAME}]`,
        `url = "${BOARD_URL}"`,
        `[mcp_servers.${LOCAL_MCP_NAME}]`,
        `url = "${BOARD_URL}"`,
        `[mcp_servers."my board"]`,
        `url = "http://localhost:4317/mcp"`,
        "[mcp_servers.linear]",
        `url = "https://mcp.linear.app"`,
      ].join("\n"),
    );
    const hidden = await codexDriver.otherBoards!({ userHome: home, cwd: home, url: BOARD_URL });
    expect(hidden).toEqual([LOCAL_MCP_NAME, "my board"]);
    const args = codexArgs({ ...base, ownMcp: { ...own, hidden } });
    expect(args).toEqual(
      expect.arrayContaining([
        "-c",
        `mcp_servers.${LOCAL_MCP_NAME}.enabled=false`,
        "-c",
        'mcp_servers."my board".enabled=false',
      ]),
    );
    expect(args.join(" ")).not.toContain("linear");
    // Without the old name registered, the run's own board is still the one it gets.
    expect(args).toContain(`mcp_servers.${RUN_MCP_NAME}.enabled=true`);
  });

  it("Codex and Claude Code: nothing to switch off when only the old name is registered", async () => {
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), `[mcp_servers.${RUN_MCP_NAME}]\nurl = "${BOARD_URL}"\n`);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { [RUN_MCP_NAME]: { url: BOARD_URL } } }));
    expect(await codexDriver.otherBoards!({ userHome: home, cwd: home, url: BOARD_URL })).toEqual([]);
    expect(await claudeDriver.otherBoards!({ userHome: home, cwd: home, url: BOARD_URL })).toEqual([]);
  });
});

describe("a session on a machine", () => {
  const RUNNER = "http://127.0.0.1:4318/mcp";

  it("Claude Code: the runner's server under the run name, and the suggested names switched off", () => {
    const args = ownMcpArgs("claude", RUNNER)!;
    expect(args).toContain("--mcp-config");
    expect(args).toContain(`--disallowedTools mcp__${LOCAL_MCP_NAME},mcp__${CLOUD_MCP_NAME}`);
    expect(ownMcpArgs("claude", RUNNER, ["team board"])).toContain(
      `mcp__${LOCAL_MCP_NAME},mcp__${CLOUD_MCP_NAME},mcp__team_board`,
    );
  });

  it("Codex: only the entries found in its config, as a key for one it hasn't got breaks its config", () => {
    expect(ownMcpArgs("codex", RUNNER)).not.toContain("enabled=false");
    expect(ownMcpArgs("codex", RUNNER, [LOCAL_MCP_NAME])).toContain(`-c mcp_servers.${LOCAL_MCP_NAME}.enabled=false`);
  });

  it("reads the entries in the machine's own config for a detached session", async () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-one-board-`));
    try {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "my board": { url: RUNNER } } }));
      expect(await otherBoardsIn("claude-code", home, home, RUNNER)).toEqual(["my board"]);
      expect(await otherBoardsIn("copilot-cli", home, home, RUNNER)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
