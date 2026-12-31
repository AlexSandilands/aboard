import type {
  AgentModelsStatus,
  ProviderId,
  ProviderSetting,
  ProvidersStatus,
  T3IntegrationStatus,
} from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve as absolute } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { agentMcpBlocker } from "../../fleet/runner/runnerWork.ts";
import {
  createProviderChecks,
  createProviders,
  codexMcpEntries,
  mcpEntriesOf,
  parseClaudeMcpList,
  parseClaudeMcpScope,
  sameMcpUrl,
  type ProviderChecks,
  type ProviderProbes,
} from "./providers.ts";
import type { TerminalHost } from "../terminal.ts";
import { harnessHomesFrom, type HarnessHomes } from "../../services/skillSync.ts";

const LIST = [
  "Checking MCP server health...",
  "",
  "atlassian: https://mcp.atlassian.com/v1/sse (SSE) - ! Needs authentication",
  "tasks: http://localhost:4317/mcp (HTTP) - ✓ Connected",
  "filesystem: npx -y @modelcontextprotocol/server-filesystem /tmp - ✓ Connected",
  "other: http://127.0.0.1:9999/mcp (HTTP) - ✗ Failed to connect",
].join("\n");

describe("sameMcpUrl", () => {
  const board = "http://127.0.0.1:4317/mcp";

  it("matches the same MCP URL however it is written", () => {
    for (const url of [
      "http://localhost:4317/mcp",
      "http://[::1]:4317/mcp",
      "http://127.0.0.1:4317/mcp/",
      "http://127.0.0.1:4317/mcp?token=x",
      "http://LocalHost:4317/mcp",
    ]) {
      expect(sameMcpUrl(board, url)).toBe(true);
    }
    expect(sameMcpUrl("http://localhost/mcp", "http://127.0.0.1:80/mcp")).toBe(true);
  });

  it("tells different or invalid URLs apart", () => {
    for (const url of [
      "http://127.0.0.1:4318/mcp",
      "http://127.0.0.1:4317/other",
      "http://example.com:4317/mcp",
      "https://127.0.0.1:4317/mcp",
      "npx some-server",
    ]) {
      expect(sameMcpUrl(board, url)).toBe(false);
    }
    expect(sameMcpUrl("nope", "nope")).toBe(false);
  });
});

describe("parseClaudeMcpList", () => {
  it("reads names, URLs and states, and skips the rest", () => {
    expect(parseClaudeMcpList(LIST)).toEqual([
      {
        name: "atlassian",
        url: "https://mcp.atlassian.com/v1/sse",
        status: "Needs authentication",
        connected: false,
      },
      {
        name: "tasks",
        url: "http://localhost:4317/mcp",
        status: "Connected",
        connected: true,
      },
      { name: "filesystem", url: null, status: "Connected", connected: true },
      {
        name: "other",
        url: "http://127.0.0.1:9999/mcp",
        status: "Failed to connect",
        connected: false,
      },
    ]);
  });
});

describe("parseClaudeMcpScope", () => {
  it("reads the first word of the scope", () => {
    expect(parseClaudeMcpScope("tasks:\n  Scope: User config (available in all your projects)\n")).toBe("user");
    expect(parseClaudeMcpScope("tasks:\n  Scope: Local config (private to you in this project)\n")).toBe("local");
    expect(parseClaudeMcpScope("tasks:\n  Scope: Project config (shared via .mcp.json)\n")).toBe("project");
    expect(parseClaudeMcpScope("nothing here")).toBeNull();
  });
});

describe("mcpEntriesOf", () => {
  it("reads names and URLs only", () => {
    const entries = mcpEntriesOf({
      mcpServers: {
        tasks: {
          type: "http",
          url: "http://127.0.0.1:4317/mcp",
          headers: { Authorization: "Bearer secret" },
        },
        local: { command: "npx", args: ["x"], env: { TOKEN: "secret" } },
      },
    });
    expect(entries).toEqual([
      { name: "tasks", url: "http://127.0.0.1:4317/mcp" },
      { name: "local", url: null },
    ]);
    expect(JSON.stringify(entries)).not.toContain("secret");
  });

  it("reads VS Code's servers key and ignores other shapes", () => {
    expect(mcpEntriesOf({ servers: { a: { url: "http://x/mcp" } } })).toEqual([{ name: "a", url: "http://x/mcp" }]);
    expect(mcpEntriesOf(null)).toEqual([]);
    expect(mcpEntriesOf({ mcpServers: "nope" })).toEqual([]);
  });
});

const BOARD = "http://127.0.0.1:4317/mcp";
const host = (env: Record<string, string> = {}): TerminalHost => ({
  platform: "linux",
  env,
  readFile: () => null,
  which: () => null,
});

const T3_OFF: T3IntegrationStatus = {
  detected: false,
  origin: null,
  environmentId: null,
  label: null,
  liveStatus: "off",
  error: null,
};

function service(
  probes: Partial<ProviderProbes>,
  opts: {
    now?: () => number;
    env?: Record<string, string>;
    t3?: T3IntegrationStatus;
    t3Refresh?: () => Promise<unknown>;
    models?: (harness: string, refresh: boolean) => Promise<AgentModelsStatus>;
    onChange?: () => void;
    userHome?: string;
    checks?: ProviderChecks;
    harnessHomes?: HarnessHomes;
  } = {},
) {
  const settings = {
    providers: [] as ProviderSetting[],
    t3TokenSet: false,
    handoffMenus: { "t3-code": true, "claude-code": true, codex: true, "copilot-cli": true },
  };
  let seedPending = false;
  const update = vi.fn<(input: { providers?: ProviderSetting[] }) => void>((input) => {
    if (input.providers) settings.providers = input.providers;
  });
  const svc = createProviders({
    services: () =>
      ({
        settings: {
          get: () => settings,
          update,
          providersSeedPending: () => seedPending,
          clearProvidersSeed: () => {
            seedPending = false;
          },
        },
      }) as never,
    mcpUrl: () => BOARD,
    host: () => host(opts.env),
    userHome: opts.userHome ?? "/home/u",
    t3Status: () => opts.t3 ?? T3_OFF,
    ...(opts.t3Refresh ? { t3Refresh: opts.t3Refresh } : {}),
    ...(opts.models ? { models: opts.models } : {}),
    ...(opts.onChange ? { onChange: opts.onChange } : {}),
    probes: {
      resolve: (command) => `/bin/${command}`,
      version: () => Promise.resolve("2.0.0"),
      claudeMcp: (_exe, args) => Promise.resolve(args[1] === "get" ? "tasks:\n  Scope: User config\n" : LIST),
      readFile: () => null,
      mtime: () => 1,
      ...probes,
    },
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.checks ? { checks: opts.checks } : {}),
    ...(opts.harnessHomes ? { harnessHomes: opts.harnessHomes } : {}),
  });
  return {
    svc,
    settings,
    update,
    pendSeed: () => {
      seedPending = true;
    },
    seedPending: () => seedPending,
  };
}

/** Lets a check running behind a served answer finish: the fake probes all answer at once. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const providerOf = (r: ProvidersStatus, id: string) => r.providers.find((p) => p.id === id)!;
const claudeOf = (r: ProvidersStatus) => providerOf(r, "claude-code");
const copilotOf = (r: ProvidersStatus) => providerOf(r, "copilot-cli");

describe("where connecting writes", () => {
  const moved = async (env: Record<string, string> = {}, userHome = homedir()) => {
    const { svc } = service({}, { env, userHome, harnessHomes: harnessHomesFrom(env, userHome) });
    return Object.fromEntries((await svc.current()).providers.map((p) => [p.id, p.movedTo]));
  };

  it("is where PROVIDERS says it is by default", async () => {
    expect(await moved()).toEqual({
      "t3-code": undefined,
      "claude-code": null,
      codex: null,
      "copilot-cli": null,
      antigravity: null,
    });
  });

  it("is said for an app that keeps its files elsewhere", async () => {
    const elsewhere = absolute("/srv/codex");
    const found = await moved({ CLAUDE_CONFIG_DIR: join(homedir(), ".config", "claude"), CODEX_HOME: elsewhere });
    expect(found["claude-code"]).toEqual({
      config: "~/.config/claude/.claude.json",
      skills: "~/.config/claude/skills",
    });
    expect(found.codex).toEqual({ config: join(elsewhere, "config.toml"), skills: join(elsewhere, "skills") });
    expect(found.antigravity).toBeNull();
  });
});

describe("providers: Claude Code", () => {
  it("finds the board's server by its URL under any name", async () => {
    const { svc } = service({});
    const claude = claudeOf(await svc.status());
    expect(claude.cli).toEqual({
      found: true,
      path: "/bin/claude",
      version: "2.0.0",
      error: null,
    });
    expect(claude.mcp).toEqual({
      registered: true,
      connected: true,
      scope: "user",
      name: "tasks",
      detail: "Connected",
      freeName: "cortex",
    });
  });

  it("reports a registered server that doesn't connect", async () => {
    const { svc } = service({
      claudeMcp: () => Promise.resolve("tasks: http://127.0.0.1:4317/mcp (HTTP) - ✗ Failed to connect"),
    });
    expect(claudeOf(await svc.status()).mcp).toMatchObject({
      registered: true,
      connected: false,
    });
  });

  it("is not registered when no server has the board's URL (another port)", async () => {
    const { svc } = service({
      claudeMcp: () => Promise.resolve("tasks: http://127.0.0.1:4318/mcp (HTTP) - ✓ Connected"),
    });
    expect(claudeOf(await svc.status()).mcp).toMatchObject({
      registered: false,
      connected: null,
    });
  });

  it("says why the CLI isn't usable", async () => {
    const { svc, settings } = service({ resolve: () => null });
    expect(claudeOf(await svc.status()).cli).toMatchObject({
      found: false,
      path: null,
      error: "claude isn't on PATH",
    });
    settings.providers = [{ id: "claude-code", enabled: true, cliPath: "/opt/claude" }];
    expect(claudeOf(await svc.status(true)).cli?.error).toBe("Not found at /opt/claude");

    const failing = service({
      version: () => Promise.reject(new Error("boom")),
    });
    expect(claudeOf(await failing.svc.status()).cli).toMatchObject({
      found: false,
      path: "/bin/claude",
      error: "boom",
    });
  });

  it("falls back to the user config when the CLI can't be asked", async () => {
    const json = JSON.stringify({
      mcpServers: {
        aboard: {
          type: "http",
          url: "http://localhost:4317/mcp/",
          headers: { Authorization: "Bearer x" },
        },
      },
    });
    const files: string[] = [];
    const { svc } = service({
      claudeMcp: () => Promise.reject(new Error("timed out")),
      readFile: (path) => {
        files.push(path);
        return path.endsWith(".claude.json") ? json : null;
      },
    });
    const claude = claudeOf(await svc.status());
    expect(claude.mcp).toMatchObject({
      registered: true,
      connected: null,
      scope: "user",
      name: "aboard",
    });
    expect(claude.mcp?.detail).toContain("timed out");
    expect(claude.mcp?.detail).not.toContain("Bearer");
    expect(files.some((f) => f.replace(/\\/g, "/") === "/home/u/.claude.json")).toBe(true);
  });
});

describe("providers: Claude Code local scope", () => {
  const stored = JSON.stringify({
    mcpServers: {},
    projects: {
      "/work/app": {
        mcpServers: { aboard: { type: "http", url: "http://localhost:4317/mcp", headers: { A: "secret" } } },
      },
    },
  });

  it("finds a server added in one project, which `claude mcp list` only shows from there", async () => {
    const { svc } = service({
      claudeMcp: () => Promise.resolve("other: http://127.0.0.1:9999/mcp (HTTP) - ✓ Connected"),
      readFile: (path) => (path.endsWith(".claude.json") ? stored : null),
    });
    const mcp = claudeOf(await svc.status()).mcp;
    expect(mcp).toMatchObject({ registered: true, connected: null, scope: "local", name: "aboard" });
    expect(mcp?.detail).toContain("--scope user");
    expect(JSON.stringify(mcp)).not.toContain("secret");
  });

  const entry = (name: string) => ({ mcpServers: { [name]: { type: "http", url: "http://localhost:4317/mcp" } } });
  const scoped = async (files: { user?: string; project?: string }, get: string) => {
    const names = [files.project, files.user].filter((name) => name !== undefined);
    const { svc } = service({
      claudeMcp: (_exe, args) =>
        Promise.resolve(
          args[1] === "get" ? get : names.map((n) => `${n}: http://localhost:4317/mcp (HTTP) - ✓ Connected`).join("\n"),
        ),
      readFile: (path) => {
        if (path.endsWith(".claude.json")) return JSON.stringify(files.user ? entry(files.user) : {});
        return path.endsWith(".mcp.json") && files.project ? JSON.stringify(entry(files.project)) : null;
      },
    });
    return claudeOf(await svc.status()).mcp;
  };

  it("says when it is only in the home folder's .mcp.json, also where the CLI doesn't state the scope", async () => {
    const project = { registered: true, scope: "project", name: "shared" };
    expect(
      await scoped({ project: "shared" }, "shared:\n  Scope: Project config (shared via .mcp.json)\n"),
    ).toMatchObject(project);
    expect(await scoped({ project: "shared" }, "nothing here")).toMatchObject(project);
  });

  it("takes the user's own entry over a project's listed beside it", async () => {
    const mcp = await scoped({ project: "shared", user: "mine" }, "  Scope: Project config\n");
    expect(mcp).toMatchObject({ registered: true, connected: true, scope: "user", name: "mine" });
  });
});

describe("providers: Copilot CLI", () => {
  const config = (url: string) =>
    JSON.stringify({
      mcpServers: { aboard: { type: "http", url, tools: ["*"] } },
    });

  it("finds the board's entry in mcp-config.json", async () => {
    const { svc } = service({
      readFile: (p) => (p.endsWith("mcp-config.json") ? config("http://localhost:4317/mcp") : null),
    });
    const copilot = copilotOf(await svc.status());
    expect(copilot.cli).toMatchObject({ found: true, path: "/bin/copilot" });
    expect(copilot.mcp).toMatchObject({
      registered: true,
      connected: null,
      name: "aboard",
      scope: "user",
    });
  });

  it("reads the config under COPILOT_HOME", async () => {
    const read = vi.fn<(p: string) => string | null>((p) =>
      p.replace(/\\/g, "/") === "/c/mcp-config.json" ? config(BOARD) : null,
    );
    const { svc } = service({ readFile: read }, { env: { COPILOT_HOME: "/c" } });
    expect(copilotOf(await svc.status()).mcp?.registered).toBe(true);
  });

  it("is not registered without a config or without the board's entry", async () => {
    expect(copilotOf(await service({}).svc.status()).mcp).toMatchObject({
      registered: false,
    });
    const other = service({ readFile: () => config("http://127.0.0.1:1/mcp") });
    expect(copilotOf(await other.svc.status()).mcp).toMatchObject({
      registered: false,
    });
  });
});

describe("providers: Codex", () => {
  const TOML = [
    'model = "gpt-5.5"',
    "[mcp_servers.other]",
    'command = "npx"',
    '[mcp_servers."my board"]',
    'url = "http://localhost:4317/mcp"',
    '[mcp_servers."my board".http_headers]',
    'Authorization = "Bearer x"',
    'url = "http://elsewhere/mcp"',
  ].join("\n");

  it("reads server names and their urls from config.toml, and nothing in sub-tables", () => {
    expect(codexMcpEntries(TOML)).toEqual([
      { name: "other", url: null },
      { name: "my board", url: "http://localhost:4317/mcp" },
    ]);
  });

  it("reads them however TOML lets them be written, and nothing from a config that isn't valid", () => {
    const toml = "[mcp_servers.'a'] # mine\nurl = 'http://a/mcp'\n[mcp_servers]\nb = { url = \"http://b/mcp\" }\n";
    expect(codexMcpEntries(toml)).toEqual([
      { name: "a", url: "http://a/mcp" },
      { name: "b", url: "http://b/mcp" },
    ]);
    expect(codexMcpEntries("[mcp_servers.a\n")).toEqual([]);
  });

  it("finds the board in config.toml under CODEX_HOME", async () => {
    const read = (p: string) => (p.replace(/\\/g, "/") === "/x/config.toml" ? TOML : null);
    const { svc } = service({ readFile: read }, { env: { CODEX_HOME: "/x" }, userHome: homedir() });
    const codex = providerOf(await svc.status(), "codex");
    expect(codex.cli).toMatchObject({ found: true, path: "/bin/codex" });
    expect(codex.mcp).toMatchObject({ registered: true, name: "my board", scope: "user" });
    const none = providerOf(await service({}).svc.status(), "codex");
    expect(none.mcp).toMatchObject({ registered: false, detail: "No Codex config yet" });
  });
});

describe("providers: refresh", () => {
  it("joins a check that is still running instead of starting another", async () => {
    let release: (() => void) | undefined;
    const claudeMcp = vi.fn<(exe: string, args: string[]) => Promise<string>>((_exe, args) =>
      args[1] === "get"
        ? Promise.resolve("tasks:\n  Scope: User config\n")
        : new Promise((resolve) => (release = () => resolve(LIST))),
    );
    const { svc } = service({ claudeMcp });
    const first = svc.status(true);
    const second = svc.status(true);
    await vi.waitFor(() => expect(release).toBeDefined());
    release?.();
    await Promise.all([first, second]);
    // One `mcp list` (and its `mcp get`) for both calls, then a refresh after it settled runs again.
    const lists = () => claudeMcp.mock.calls.filter(([, args]) => args[1] === "list").length;
    expect(lists()).toBe(1);
    claudeMcp.mockImplementation((_exe, args) => Promise.resolve(args[1] === "get" ? "" : LIST));
    await svc.status(true);
    expect(lists()).toBe(2);
  });
});

describe("providers: the boards of one runner", () => {
  it("share a check when they are set up alike, and keep apart when only a switched-off provider's path differs", async () => {
    const checks = createProviderChecks();
    const version = vi.fn<ProviderProbes["version"]>((path) => Promise.resolve(`of ${path}`));
    const board = (codexPath: string) => {
      const made = service({ version }, { checks });
      made.settings.providers = [
        { id: "claude-code", enabled: true, cliPath: null },
        { id: "codex", enabled: false, cliPath: codexPath },
      ];
      return made.svc;
    };
    const codexOf = async (svc: ReturnType<typeof board>) => providerOf(await svc.status(), "codex").cli;
    expect(await codexOf(board("codex-work"))).toMatchObject({ version: "of /bin/codex-work" });
    const asked = version.mock.calls.length;
    expect(await codexOf(board("codex-work"))).toMatchObject({ version: "of /bin/codex-work" });
    expect(version).toHaveBeenCalledTimes(asked);
    expect(await codexOf(board("codex-play"))).toMatchObject({ version: "of /bin/codex-play" });
  });
});

describe("providers: Antigravity", () => {
  const agyOf = (status: ProvidersStatus) => status.providers.find((p) => p.id === "antigravity")!;

  it("finds the board in ~/.gemini/config/mcp_config.json by its serverUrl, whatever GEMINI_HOME says", async () => {
    const read = vi.fn<ProviderProbes["readFile"]>((path) =>
      path === join("/home/u", ".gemini", "config", "mcp_config.json")
        ? JSON.stringify({
            mcpServers: { tasks: { serverUrl: "http://localhost:4317/mcp/" }, other: { command: "x" } },
          })
        : null,
    );
    const { svc } = service({ readFile: read }, { env: { GEMINI_HOME: "/gem" } });
    expect(agyOf(await svc.status()).mcp).toMatchObject({ registered: true, name: "tasks", scope: "user" });
  });

  it("reads an empty or missing mcp_config.json as nothing set up yet, and another server as not the board", async () => {
    for (const text of [null, "", "  \n"]) {
      const { svc } = service({ readFile: () => text });
      expect(agyOf(await svc.status()).mcp).toMatchObject({
        registered: false,
        detail: "No MCP servers set up for Antigravity yet",
      });
    }
    const { svc } = service({
      readFile: (path) =>
        path === join("/home/u", ".gemini", "config", "mcp_config.json")
          ? JSON.stringify({ mcpServers: { else: { serverUrl: "http://localhost:9999/mcp" } } })
          : null,
    });
    expect(agyOf(await svc.status()).mcp).toMatchObject({ registered: false });
  });

  it("asks agy for its version again only when its binary changes or on a re-check", async () => {
    let time = 0;
    let mtime = 1;
    const version = vi.fn<(exe: string) => Promise<string>>(() => Promise.resolve("1.5.14"));
    const { svc } = service(
      { version: (exe, label) => (exe.endsWith("/agy") ? version(exe) : Promise.resolve(label)), mtime: () => mtime },
      { now: () => time },
    );
    expect(agyOf(await svc.status()).cli).toMatchObject({ found: true, path: "/bin/agy", version: "1.5.14" });
    time = 10 * 61_000;
    await svc.status();
    await settle();
    expect(version).toHaveBeenCalledTimes(1);
    mtime = 2;
    time = 20 * 61_000;
    await svc.status();
    expect(version).toHaveBeenCalledTimes(2);
    await svc.status(true);
    expect(version).toHaveBeenCalledTimes(3);
  });
});

describe("providers: cache", () => {
  it("reuses an answer for a minute, until refreshed or a CLI path changes", async () => {
    let time = 0;
    const version = vi.fn<(exe: string) => Promise<string>>(() => Promise.resolve("2.0.0"));
    const { svc, settings } = service({ version }, { now: () => time });
    await svc.status();
    await svc.status();
    expect(version).toHaveBeenCalledTimes(4); // claude, codex, copilot and agy, once
    time = 61_000;
    await svc.status();
    // agy is asked once per binary: its answer is kept past the minute.
    expect(version).toHaveBeenCalledTimes(7);
    await settle();
    await svc.status(true);
    expect(version).toHaveBeenCalledTimes(11);
    settings.providers = [{ id: "copilot-cli", enabled: true, cliPath: "/opt/copilot" }];
    await svc.status();
    expect(version).toHaveBeenCalledTimes(14);
  });
});

describe("providers: an expired answer", () => {
  const listFor = (state: string) => `tasks: ${BOARD} (HTTP) - ${state}`;
  const UP = listFor("✓ Connected");
  const DOWN = listFor("✗ Failed to connect");
  const connected = async (answer: Promise<ProvidersStatus>) => claudeOf(await answer).mcp?.connected;

  /** `claude mcp list` calls wait until the test answers them. */
  function slowList() {
    const waiting: ((list: string) => void)[] = [];
    const claudeMcp = vi.fn<ProviderProbes["claudeMcp"]>((_exe, args) =>
      args[1] === "get" ? Promise.resolve("") : new Promise((resolve) => waiting.push(resolve)),
    );
    const answer = async (index: number, list: string) => {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(index));
      waiting[index]!(list);
      await settle();
    };
    return { claudeMcp, answer, lists: () => waiting.length };
  }

  async function warmed() {
    const clock = { time: 0 };
    const list = slowList();
    const onChange = vi.fn<() => void>();
    const made = service({ claudeMcp: list.claudeMcp }, { now: () => clock.time, onChange });
    const first = made.svc.status();
    await list.answer(0, UP);
    await first;
    clock.time = 61_000;
    return { ...made, ...list, clock, onChange };
  }

  it("is served at once while one check runs behind it, and a different result is announced", async () => {
    const { svc, answer, lists, onChange } = await warmed();
    const stale = await svc.status();
    expect(claudeOf(stale).mcp?.connected).toBe(true);
    expect(stale.checkedAt).toBe(new Date(0).toISOString());
    expect(await connected(svc.status())).toBe(true);
    expect(lists()).toBe(2);
    await answer(1, DOWN);
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = await svc.status();
    expect(claudeOf(next).mcp?.connected).toBe(false);
    expect(next.checkedAt).toBe(new Date(61_000).toISOString());
    expect(lists()).toBe(2);
  });

  it("is not announced when the new check finds the same", async () => {
    const { svc, answer, onChange } = await warmed();
    await svc.status();
    await answer(1, UP);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is waited past by a re-check, which doesn't settle for the check already running behind it", async () => {
    const { svc, answer, lists, onChange } = await warmed();
    await svc.status();
    await vi.waitFor(() => expect(lists()).toBe(2));
    const rechecked = svc.status(true);
    const joined = svc.status(true);
    await answer(2, DOWN);
    expect(await connected(rechecked)).toBe(false);
    expect(await connected(joined)).toBe(false);
    expect(lists()).toBe(3);
    // Whoever got the old answer hears of the re-check's, and the overtaken check doesn't put it back.
    expect(onChange).toHaveBeenCalledTimes(1);
    await answer(1, UP);
    expect(await connected(svc.status())).toBe(false);
  });

  it("is not what a runner's T3 Code blocker decides from", async () => {
    let time = 0;
    let list = "";
    const { svc } = service(
      { claudeMcp: (_exe, args) => Promise.resolve(args[1] === "get" ? "" : list) },
      { now: () => time },
    );
    expect(await agentMcpBlocker(() => svc.current())).toContain("connect them under Settings › Providers");
    list = UP;
    time = 61_000;
    expect(await agentMcpBlocker(() => svc.current())).toBeNull();
  });

  it("is not served for another set of providers", async () => {
    const { svc, settings, answer } = await warmed();
    settings.providers = [{ id: "claude-code", enabled: true, cliPath: null }];
    const changed = svc.status();
    await answer(1, DOWN);
    expect(await connected(changed)).toBe(false);
  });

  it("stays when the new check throws, and the next call tries again", async () => {
    let time = 0;
    let broken = false;
    const resolve = vi.fn<ProviderProbes["resolve"]>((command) => {
      if (broken) throw new Error("boom");
      return `/bin/${command}`;
    });
    const { svc } = service({ resolve }, { now: () => time });
    await svc.status(false, "cli");
    time = 61_000;
    broken = true;
    for (let call = 1; call <= 2; call += 1) {
      resolve.mockClear();
      expect(claudeOf(await svc.status(false, "cli")).cli?.found).toBe(true);
      expect(resolve).toHaveBeenCalled();
      await settle();
    }
    await expect(svc.status(true, "cli")).rejects.toThrow("boom");
  });
});

// A machine's runner checks its own agent apps; Cortex has none (cortex.ts refuses providers and agentModels).
describe("providers: checks behind served answers, on a machine's runner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const modelsReply = (value: string) =>
    JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: "models", response: { models: [{ value }] } },
    });

  function board() {
    vi.useFakeTimers();
    const state = { version: "2.0.0", model: "opus" };
    const probes = {
      claudeInit: vi.fn<() => Promise<string>>(() => Promise.resolve(modelsReply(state.model))),
      codexModels: vi.fn<() => Promise<unknown[]>>(() => Promise.resolve([{ data: [{ model: "gpt" }] }])),
      copilotHelp: vi.fn<() => Promise<string>>(() => Promise.resolve("")),
      antigravityModels: vi.fn<() => Promise<string>>(() => Promise.resolve("gemini")),
    };
    const h = createTestHarness({
      role: "runner",
      pollers: true,
      integrations: {
        providerProbes: {
          resolve: (command) => `/bin/${command}`,
          version: () => Promise.resolve(state.version),
          claudeMcp: () => Promise.resolve(""),
          readFile: () => null,
          mtime: () => null,
        },
        agentModelProbes: {
          resolve: (command) => `/bin/${command}`,
          version: () => Promise.resolve("2.0.0"),
          mtime: () => 1,
          ...probes,
        },
      },
    });
    h.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true, cliPath: null },
        { id: "codex", enabled: true, cliPath: null },
      ],
    });
    h.events.length = 0;
    const announced = () => h.events.filter((e) => e.type === "providers.changed");
    return { h, state, probes, announced };
  }

  it("announces a providers or models check that found something new", async () => {
    const { h, state, announced } = board();
    await h.integrations.providers();
    await h.integrations.agentModels();
    state.version = "2.1.0";
    vi.setSystemTime(Date.now() + 61_000);
    await h.integrations.providers(false, "cli");
    await vi.advanceTimersByTimeAsync(0);
    expect(announced()).toEqual([{ type: "providers.changed", providers: h.services.settings.get().providers }]);
    state.model = "haiku";
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await h.integrations.agentModels();
    await vi.advanceTimersByTimeAsync(0);
    expect(announced()).toHaveLength(2);
  });

  it("checks the added providers once, shortly after start", async () => {
    const { h, probes } = board();
    h.integrations.start();
    try {
      expect(probes.claudeInit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probes.claudeInit).toHaveBeenCalledTimes(1);
      expect(probes.codexModels).toHaveBeenCalledTimes(1);
      expect(probes.copilotHelp).not.toHaveBeenCalled();
      expect(probes.antigravityModels).not.toHaveBeenCalled();
    } finally {
      h.integrations.stop();
    }
  });

  it("checks nothing when the board stops first", async () => {
    const { h, probes } = board();
    h.integrations.start();
    h.integrations.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probes.claudeInit).not.toHaveBeenCalled();
    expect(probes.codexModels).not.toHaveBeenCalled();
  });
});

describe("providers: T3 Code and models", () => {
  it("lists every provider in order, with T3 Code's live status and whether a token is saved", async () => {
    const { svc, settings } = service(
      {},
      { t3: { ...T3_OFF, detected: true, origin: "http://127.0.0.1:3773", liveStatus: "ok" } },
    );
    settings.t3TokenSet = true;
    const result = await svc.status();
    expect(result.providers.map((p) => p.id)).toEqual([
      "t3-code",
      "claude-code",
      "codex",
      "copilot-cli",
      "antigravity",
    ]);
    expect(providerOf(result, "t3-code")).toMatchObject({
      cli: null,
      mcp: null,
      models: null,
      t3: { detected: true, origin: "http://127.0.0.1:3773", liveStatus: "ok", tokenSet: true },
    });
  });

  it("checks T3 Code again on a re-check only, and shows what that found", async () => {
    const opts: { t3?: T3IntegrationStatus; t3Refresh?: () => Promise<unknown> } = {};
    const t3Refresh = vi.fn<() => Promise<unknown>>(() => {
      opts.t3 = { ...T3_OFF, detected: true, origin: "http://127.0.0.1:3773", liveStatus: "ok" };
      return Promise.resolve(opts.t3);
    });
    opts.t3Refresh = t3Refresh;
    const { svc } = service({}, opts);
    expect(providerOf(await svc.status(), "t3-code").t3?.detected).toBe(false);
    expect(t3Refresh).not.toHaveBeenCalled();
    expect(providerOf(await svc.status(true), "t3-code").t3).toMatchObject({ detected: true, liveStatus: "ok" });
    expect(t3Refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the last T3 Code status when the re-check throws", async () => {
    const { svc } = service({}, { t3Refresh: () => Promise.reject(new Error("boom")) });
    expect(providerOf(await svc.status(true), "t3-code").t3?.detected).toBe(false);
  });

  it("scans models only for providers added and on", async () => {
    const models = vi.fn<(harness: string) => Promise<AgentModelsStatus>>((harness) =>
      Promise.resolve({
        harness,
        models: [{ id: "opus", label: "Opus", efforts: null }],
        cliVersion: "2.0.0",
        scannedAt: "2026-11-03T00:00:00.000Z",
        error: null,
      } as unknown as AgentModelsStatus),
    );
    const { svc, settings } = service({}, { models });
    expect(claudeOf(await svc.status()).models).toBeNull();
    expect(models).not.toHaveBeenCalled();
    settings.providers = [
      { id: "claude-code", enabled: true, cliPath: null },
      { id: "copilot-cli", enabled: false, cliPath: null },
    ];
    const result = await svc.status();
    expect(claudeOf(result).models).toEqual({ count: 1, scannedAt: "2026-11-03T00:00:00.000Z", error: null });
    expect(copilotOf(result).models).toBeNull();
    expect(models.mock.calls.map(([harness]) => harness)).toEqual(["claude-code"]);
  });
});

describe("providers: seeding from detection", () => {
  it("adds, once, the offered providers whose MCP server is registered or whose hand-off entry showed", async () => {
    const { svc, settings, pendSeed, seedPending } = service({
      // Claude Code's and Copilot's CLIs run; Codex's doesn't, but its config has the board.
      resolve: (command) => (command === "codex" ? null : `/bin/${command}`),
      readFile: (path) =>
        path.replace(/\\/g, "/").endsWith("config.toml")
          ? '[mcp_servers.board]\nurl = "http://127.0.0.1:4317/mcp"'
          : null,
    });
    settings.providers = [{ id: "claude-code", enabled: false, cliPath: "/opt/claude" }];
    settings.handoffMenus["copilot-cli"] = true;
    expect(await svc.seedFromDetection()).toEqual([]);
    pendSeed();
    // Copilot's hand-off entry showed, but the board doesn't offer it (ADR 0022).
    expect(await svc.seedFromDetection()).toEqual(["codex"]);
    expect(settings.providers).toEqual([
      { id: "claude-code", enabled: false, cliPath: "/opt/claude" },
      { id: "codex", enabled: true, cliPath: null },
    ]);
    expect(seedPending()).toBe(false);
  });

  it("leaves out a CLI the user hid from the hand-off menus, T3 Code without a token, and Codex", async () => {
    const { svc, settings, pendSeed, update } = service(
      { claudeMcp: () => Promise.resolve("") },
      { t3: { ...T3_OFF, detected: true } },
    );
    // Codex had no hand-off entry before providers were opt-in, so its CLI alone doesn't add it.
    settings.handoffMenus = { "t3-code": true, "claude-code": false, codex: true, "copilot-cli": false };
    pendSeed();
    expect(await svc.seedFromDetection()).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });
});

// As a machine's runner answers them, for the machine's own agent apps.
describe("GET /api/providers", () => {
  it("serves the status and refreshes on request", async () => {
    const version = vi.fn<(exe: string) => Promise<string>>(() => Promise.resolve("2.0.0"));
    const h = createTestHarness({
      role: "runner",
      integrations: {
        providerProbes: {
          resolve: (command) => `/bin/${command}`,
          version,
          claudeMcp: () => Promise.resolve("aboard: http://127.0.0.1:4317/mcp (HTTP) - ✓ Connected"),
          readFile: () => null,
          mtime: () => null,
        },
      },
    });
    const first = await h.request("/api/providers");
    const body = (await first.json()) as ProvidersStatus;
    expect(body.providers.map((x) => x.id)).toEqual(["t3-code", "claude-code", "codex", "copilot-cli", "antigravity"]);
    expect(body.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    await h.request("/api/providers");
    const calls = version.mock.calls.length;
    await h.request("/api/providers?refresh=1");
    expect(version.mock.calls.length).toBe(calls + 4);
  });
});

describe("GET /api/providers: T3 Code started after the board", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("finds T3 Code on a re-check, with no timer running", async () => {
    const t3Home = mkdtempSync(join(tmpdir(), "t3home-"));
    homes.push(t3Home);
    mkdirSync(join(t3Home, "userdata"));
    const origin = "http://127.0.0.1:3773";
    const h = createTestHarness({
      role: "runner",
      t3Home,
      integrations: {
        providerProbes: { resolve: () => null, version: () => Promise.resolve("2.0.0"), readFile: () => null },
        fetch: (url) =>
          Promise.resolve(
            url.endsWith("/.well-known/t3/environment")
              ? new Response(JSON.stringify({ environmentId: "env-1", label: "MY-PC" }))
              : new Response("{}", { status: 404 }),
          ),
      },
    });
    const t3Of = async (path: string) =>
      ((await (await h.request(path)).json()) as ProvidersStatus).providers.find((p) => p.id === "t3-code")!.t3!;

    // The board came up first: no runtime file, and a plain read doesn't look again.
    expect((await t3Of("/api/providers")).detected).toBe(false);
    writeFileSync(
      join(t3Home, "userdata", "server-runtime.json"),
      JSON.stringify({
        version: 1,
        pid: 1,
        host: "127.0.0.1",
        port: 3773,
        origin,
        startedAt: "2026-10-12T22:36:33.817Z",
      }),
    );
    expect((await t3Of("/api/providers")).detected).toBe(false);
    expect(await t3Of("/api/providers?refresh=1")).toMatchObject({ detected: true, origin });
    expect((await t3Of("/api/providers")).detected).toBe(true);
  });
});

describe("providers: the CLI-only answer", () => {
  it("runs no MCP check or model scan, and shares the CLI checks with the full answer", async () => {
    const claudeMcp = vi.fn<ProviderProbes["claudeMcp"]>(() => Promise.resolve(LIST));
    const models = vi.fn<(harness: string) => Promise<AgentModelsStatus>>(() =>
      Promise.reject(new Error("not scanned")),
    );
    const version = vi.fn<(exe: string) => Promise<string>>(() => Promise.resolve("2.0.0"));
    const { svc, settings } = service({ claudeMcp, version }, { models });
    settings.providers = [{ id: "claude-code", enabled: true, cliPath: null }];
    const quick = await svc.status(false, "cli");
    expect(claudeOf(quick)).toMatchObject({ cli: { found: true, version: "2.0.0" }, mcp: null, models: null });
    expect(quick.providers.map((p) => p.id)).toEqual(["t3-code", "claude-code", "codex", "copilot-cli", "antigravity"]);
    expect(claudeMcp).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
    expect(version).toHaveBeenCalledTimes(4);
    // The full answer reuses the minute's CLI checks.
    await svc.status();
    expect(version).toHaveBeenCalledTimes(4);
    expect(claudeMcp).toHaveBeenCalled();
  });
});

describe("providers: an entry switched off, and a free name", () => {
  const board = "http://localhost:4317/mcp";
  const CODEX = (off: string) =>
    `[mcp_servers.cortex]\nurl = "https://ai.example.com/mcp"\n[mcp_servers.tasks]\nurl = "${board}"\n${off}`;
  const AGY = (off: object) =>
    JSON.stringify({
      mcpServers: { cortex: { serverUrl: "https://ai.example.com/mcp" }, tasks: { serverUrl: board, ...off } },
    });
  const mcpOf = async (id: ProviderId, file: string, text: string | null) =>
    providerOf(
      await service({ readFile: (path) => (path.replace(/\\/g, "/").endsWith(file) ? text : null) }).svc.status(),
      id,
    ).mcp;

  it.each([
    ["codex", ".codex/config.toml", CODEX("enabled = false\n"), CODEX("enabled = true\n")],
    ["antigravity", "config/mcp_config.json", AGY({ disabled: true }), AGY({ disabled: false })],
  ] as const)("doesn't count the board %s has switched off, and says so", async (id, file, off, on) => {
    expect(await mcpOf(id, file, off)).toMatchObject({
      registered: false,
      switchedOff: "tasks",
      detail: expect.stringContaining('has the board as "tasks", but it\'s switched off there'),
    });
    const active = await mcpOf(id, file, on);
    expect(active).toMatchObject({ registered: true, name: "tasks" });
    expect(active!.switchedOff).toBeUndefined();
  });

  it("says a name nothing there has, and none for a config it can't read", async () => {
    expect((await mcpOf("codex", ".codex/config.toml", CODEX("")))!.freeName).toBe("cortex-2");
    expect((await mcpOf("codex", ".codex/config.toml", null))!.freeName).toBe("cortex");
    expect((await mcpOf("codex", ".codex/config.toml", "[mcp_servers.cortex\n"))!.freeName).toBeUndefined();
    expect((await mcpOf("antigravity", "config/mcp_config.json", AGY({})))!.freeName).toBe("cortex-2");
    expect((await mcpOf("antigravity", "config/mcp_config.json", "{ not json"))!.freeName).toBeUndefined();
    const claude = JSON.stringify({ mcpServers: { cortex: { url: "https://ai.example.com/mcp" } } });
    expect((await mcpOf("claude-code", ".claude.json", claude))!.freeName).toBe("cortex-2");
  });
});
