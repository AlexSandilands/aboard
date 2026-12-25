import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, CLOUD_MCP_NAME, LOCAL_MCP_NAME, RUN_MCP_NAME } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentArgs, claudeDriver, type AgentArgsInput } from "./agents/headlessAgent.ts";
import { codexArgs, codexDriver } from "./agents/headlessDrivers.ts";
import { ownMcpArgs } from "./remoteTerminal.ts";
import { otherBoardNames, otherBoardsIn, threadBoardName } from "./agents/userMcp.ts";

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

  it("finds the board of every board of the server a run on one of them has, under any name Connect gave it", () => {
    const one = "http://127.0.0.1:4318/b/k3f9x2ab/mcp";
    expect(
      otherBoardNames(
        [
          entry(CLOUD_MCP_NAME, "https://ai.example.com/mcp"),
          entry(`${CLOUD_MCP_NAME}-2`, "http://127.0.0.1:4318/mcp"),
          // Its port has changed since.
          entry(`${CLOUD_MCP_NAME}-3`, "http://127.0.0.1:4999/mcp"),
          entry("tasks", "http://localhost:4318/mcp/"),
          entry("personal", "http://127.0.0.1:4318/b/p8q2m4zz/mcp"),
          entry("elsewhere", "http://127.0.0.1:4999/b/k3f9x2ab/mcp"),
          entry(`${CLOUD_MCP_NAME}-analyst`, "https://ai.example.com/mcp"),
        ],
        one,
      ),
    ).toEqual([CLOUD_MCP_NAME, `${CLOUD_MCP_NAME}-2`, `${CLOUD_MCP_NAME}-3`, "tasks", "personal"]);
  });
});

describe("a run for each provider", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), `${BRAND.id}-one-board-`));
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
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

  it("on a server's second board: leaves out the entry for all of them that Connect put in as cortex-2", async () => {
    const one = "http://127.0.0.1:4318/b/k3f9x2ab/mcp";
    const second = `${CLOUD_MCP_NAME}-2`;
    const servers = {
      [CLOUD_MCP_NAME]: { url: "https://ai.example.com/mcp" },
      [second]: { url: "http://127.0.0.1:4318/mcp" },
    };
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: servers }));
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex", "config.toml"),
      Object.entries(servers)
        .map(([name, { url }]) => `[mcp_servers.${name}]\nurl = "${url}"\n`)
        .join("\n"),
    );
    const ctx = { userHome: home, cwd: home, url: one };
    const claude = agentArgs({ ...base, ownMcp: { ...own, url: one, hidden: await claudeDriver.otherBoards!(ctx) } });
    expect(claude.slice(claude.indexOf("--disallowedTools") + 1)).toContain(`mcp__${second}`);
    const codex = codexArgs({ ...base, ownMcp: { ...own, url: one, hidden: await codexDriver.otherBoards!(ctx) } });
    expect(codex).toContain(`mcp_servers.${second}.enabled=false`);
    // A session the runner starts for the user, too.
    expect(await otherBoardsIn("codex", home, home, one)).toContain(second);
  });

  it("Claude Code: reads the config folder the run inherits, not only the one in the home folder", async () => {
    const one = "http://127.0.0.1:4318/b/k3f9x2ab/mcp";
    const second = `${CLOUD_MCP_NAME}-2`;
    const custom = join(home, "work config");
    mkdirSync(custom);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    writeFileSync(
      join(custom, ".claude.json"),
      JSON.stringify({ mcpServers: { [second]: { url: "http://127.0.0.1:4318/mcp" } } }),
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", custom);
    const hidden = await claudeDriver.otherBoards!({ userHome: home, cwd: home, url: one });
    expect(hidden).toEqual([second]);
    const args = agentArgs({ ...base, ownMcp: { ...own, url: one, hidden } });
    expect(args.slice(args.indexOf("--disallowedTools") + 1)).toContain(`mcp__${second}`);
  });

  it("a T3 Code thread, on the user's own setup: the name its agent has the board under", async () => {
    const url = "http://127.0.0.1:4318/mcp";
    const second = `${CLOUD_MCP_NAME}-2`;
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { [CLOUD_MCP_NAME]: { url } } }));
    mkdirSync(join(home, ".codex"));
    const codex = (enabled: boolean) =>
      writeFileSync(
        join(home, ".codex", "config.toml"),
        `[mcp_servers.${CLOUD_MCP_NAME}]\nurl = "https://other.example.com/mcp"\n` +
          `[mcp_servers.${second}]\nurl = "${url}"\nenabled = ${enabled}\n`,
      );
    const nameFor = async (instanceId: string) => (await threadBoardName(instanceId, home, home, url)).name;
    codex(true);
    expect(await nameFor("codex")).toBe(second);
    expect(await nameFor("claudeAgent")).toBe(CLOUD_MCP_NAME);
    // An instance that could be any agent's.
    expect(await nameFor("mine")).toBe(`${CLOUD_MCP_NAME} (${second} in Codex)`);
    // Switched off or taken out by hand, it leaves the name prompts are written with to the other server.
    const other = "https://other.example.com/mcp";
    const gone = { name: null, taken: { name: CLOUD_MCP_NAME, harness: "codex", inProject: false } };
    const read = (instanceId: string) => threadBoardName(instanceId, home, home, url);
    codex(false);
    expect(await read("codex")).toEqual(gone);
    writeFileSync(join(home, ".codex", "config.toml"), `[mcp_servers.${CLOUD_MCP_NAME}]\nurl = "${other}"\n`);
    expect(await read("codex")).toEqual(gone);
    expect(await read("mine")).toEqual({ name: CLOUD_MCP_NAME, taken: null });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    expect(await read("mine")).toEqual(gone);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { [CLOUD_MCP_NAME]: { url: other } } }));
    expect(await read("claudeAgent")).toEqual({ name: null, taken: { ...gone.taken, harness: "claude-code" } });
    // The board itself switched off, or nothing at all: the name leads nowhere else.
    for (const text of [`[mcp_servers.${CLOUD_MCP_NAME}]\nurl = "${url}"\nenabled = false\n`, ""]) {
      writeFileSync(join(home, ".codex", "config.toml"), text);
      expect(await read("codex")).toEqual({ name: null, taken: null });
    }
  });

  it("a T3 Code thread with Claude Code: never a name the project uses for another server", async () => {
    const url = "http://127.0.0.1:4318/mcp";
    const cwd = join(home, "repo");
    mkdirSync(cwd);
    const taken = { name: CLOUD_MCP_NAME, harness: "claude-code", inProject: true };
    const write = (user: Record<string, string>, local: Record<string, string>, project: Record<string, string>) => {
      const servers = (urls: Record<string, string>) => ({
        mcpServers: Object.fromEntries(Object.entries(urls).map(([name, at]) => [name, { url: at }])),
      });
      writeFileSync(
        join(home, ".claude.json"),
        JSON.stringify({ ...servers(user), projects: { [cwd]: servers(local) } }),
      );
      writeFileSync(join(cwd, ".mcp.json"), JSON.stringify(servers(project)));
    };
    const read = () => threadBoardName("claudeAgent", home, cwd, url);
    const user = { [CLOUD_MCP_NAME]: url };
    const theirs = { [CLOUD_MCP_NAME]: "https://other.example.com/mcp" };
    write(user, theirs, {});
    expect(await read()).toEqual({ name: null, taken });
    write(user, {}, theirs);
    expect(await read()).toEqual({ name: null, taken });
    // The folder's own entry is over the project's.
    write(user, user, theirs);
    expect(await read()).toEqual({ name: CLOUD_MCP_NAME, taken: null });
    write({ ...user, "my-board": url }, theirs, {});
    expect(await read()).toEqual({ name: "my-board", taken: null });
    // The user has no entry for the board at all.
    write({}, theirs, {});
    expect(await read()).toEqual({ name: null, taken });
    write({}, {}, {});
    expect(await read()).toEqual({ name: null, taken: null });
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
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    try {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "my board": { url: RUNNER } } }));
      expect(await otherBoardsIn("claude-code", home, home, RUNNER)).toEqual(["my board"]);
      expect(await otherBoardsIn("copilot-cli", home, home, RUNNER)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
