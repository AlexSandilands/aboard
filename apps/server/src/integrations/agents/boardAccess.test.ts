import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentHarness, BoardMcpEntry } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { homeEnvironment } from "../childEnv.ts";
import { type BoardAccessDeps, createBoardAccess } from "./boardAccess.ts";
import { codexMcpEntries, mcpConfigPath, mcpEntriesOf, type McpEntry } from "./providers.ts";

const URL_NOW = "http://127.0.0.1:4318/mcp";
const INSTANCE = "0c0f1d1e-0000-4000-8000-000000000001";

/** The user's config as each CLI writes it, with something in it that isn't an MCP server. */
const write = (provider: AgentHarness, path: string, entries: McpEntry[]) => {
  mkdirSync(dirname(path), { recursive: true });
  if (provider === "codex") {
    const tables = entries.map((e) =>
      e.url
        ? `[mcp_servers.${e.name}]\nurl = "${e.url}"\n${e.disabled ? "enabled = false\n" : ""}`
        : `[mcp_servers.${e.name}]\ncommand = "npx"\n`,
    );
    writeFileSync(path, `model = "gpt"\n\n${tables.join("\n")}`);
    return;
  }
  const key = provider === "antigravity" ? "serverUrl" : "url";
  const servers = Object.fromEntries(
    entries.map((e) => [
      e.name,
      e.url ? { [key]: e.url, ...(e.disabled ? { disabled: true } : {}) } : { command: "npx" },
    ]),
  );
  writeFileSync(path, JSON.stringify({ theme: "dark", mcpServers: servers }));
};

/** Board access whose jobs are never stopped, unless a test passes a signal. */
const lasting = (deps: BoardAccessDeps) => {
  const access = createBoardAccess(deps);
  const never = new AbortController().signal;
  return {
    connect: (provider: AgentHarness, ours: BoardMcpEntry | null, signal = never) =>
      access.connect(provider, ours, signal),
    disconnect: (provider: AgentHarness, entry: BoardMcpEntry, signal = never) =>
      access.disconnect(provider, entry, signal),
  };
};

/** The CLIs' own `mcp add` and `mcp remove`, as Claude Code 2, Codex and agy answer them. */
function setup(
  provider: AgentHarness,
  entries: McpEntry[],
  over: Partial<BoardAccessDeps> & { answers?: Record<string, string | null> } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "board-access-"));
  const bin = join(home, "my tools");
  mkdirSync(bin);
  const names = { "claude-code": "claude", codex: "codex", "copilot-cli": "copilot", antigravity: "agy" };
  const exe = join(bin, names[provider]);
  writeFileSync(exe, "");
  const path = mcpConfigPath(provider, home, {});
  const read = (): McpEntry[] => {
    try {
      const text = readFileSync(path, "utf8");
      return provider === "codex" ? codexMcpEntries(text) : mcpEntriesOf(JSON.parse(text));
    } catch {
      return [];
    }
  };
  if (entries.length > 0) write(provider, path, entries);
  const calls: string[][] = [];
  const { answers = {}, ...deps } = over;
  const made = {
    mcpUrl: () => URL_NOW,
    instanceId: INSTANCE,
    userHome: home,
    env: () => ({ PATH: bin }),
    cliFor: () => null,
    fetch: async (url) => {
      const origin = new URL(url).origin;
      if (!(origin in answers)) throw new TypeError("fetch failed");
      return Response.json({ instanceId: answers[origin] });
    },
    run: async (ranExe, args) => {
      calls.push([ranExe, ...args]);
      const now = read();
      if (args[1] === "remove") {
        const name = args.at(-1)!;
        if (provider !== "codex" && !now.some((e) => e.name === name)) return { code: 1, stdout: "", stderr: "none" };
        write(
          provider,
          path,
          now.filter((e) => e.name !== name),
        );
        return { code: 0, stdout: "", stderr: "" };
      }
      const url = args.find((a) => a.startsWith("http://"))!;
      const name = provider === "codex" ? args[2]! : args.at(-2)!;
      if (provider === "claude-code" && now.some((e) => e.name === name)) {
        return { code: 1, stdout: "", stderr: `MCP server ${name} already exists in user config` };
      }
      write(provider, path, [...now.filter((e) => e.name !== name), { name, url }]);
      return { code: 0, stdout: "", stderr: "" };
    },
    ...deps,
  } satisfies BoardAccessDeps;
  return { access: lasting(made), deps: made, run: made.run, calls, read, exe, path, home };
}

const cortex = (url: string | null): McpEntry => ({ name: "cortex", url });
const linear: McpEntry = { name: "linear", url: "https://mcp.linear.app/mcp" };
const added: BoardMcpEntry = { name: "cortex", url: URL_NOW };

const PROVIDERS_WITH_CLI: AgentHarness[] = ["claude-code", "codex", "antigravity"];

describe.each(PROVIDERS_WITH_CLI)("board access in %s", (provider) => {
  it("adds this machine's address with the provider's own command, beside the user's servers", async () => {
    const t = setup(provider, [linear]);
    expect(await t.access.connect(provider, null)).toEqual({ ours: added });
    expect(t.read()).toEqual([linear, added]);
    const args = {
      "claude-code": ["mcp", "add", "--scope", "user", "--transport", "http", "cortex", URL_NOW],
      codex: ["mcp", "add", "cortex", "--url", URL_NOW],
      antigravity: ["mcp", "add", "--type", "http", "cortex", URL_NOW],
      "copilot-cli": [],
    }[provider];
    expect(t.calls).toEqual([[t.exe, ...args]]);
  });

  it("replaces only the entry Cortex added or this runner answers at, and leaves every other one that has the name", async () => {
    const gone = { name: "cortex", url: "http://127.0.0.1:4999/mcp" };
    const second = { ...added, name: "cortex-2" };
    const answers = {
      // This runner at an address it had before, this runner now, and somebody else's.
      "http://127.0.0.1:4999": INSTANCE,
      "http://127.0.0.1:4318": INSTANCE,
      "http://127.0.0.1:5999": "another runner",
    };
    const cases: Array<[why: string, before: McpEntry, ours: BoardMcpEntry | null, answer: BoardMcpEntry | null]> = [
      ["the board under a name of the user's", { name: "my-board", url: "http://localhost:4318/mcp/" }, null, null],
      [
        "what Cortex added at an address that has gone",
        { ...gone, url: "http://127.0.0.1:4418/mcp" },
        { ...gone, url: "http://127.0.0.1:4418/mcp" },
        added,
      ],
      [
        "what Cortex added under another name",
        { name: "cortex-2", url: "http://127.0.0.1:5999/mcp" },
        { name: "cortex-2", url: "http://127.0.0.1:5999/mcp" },
        added,
      ],
      ["this same runner at another address", gone, null, added],
      ["one board of this same runner", cortex("http://127.0.0.1:4318/b/k3f9x2ab/mcp"), null, second],
      ["a server on this computer that may only be stopped", cortex("http://localhost:4418/mcp"), null, second],
      ["some other tool on this computer", cortex("http://localhost:9000/some/other/tool"), null, second],
      ["another runner's board", cortex("http://127.0.0.1:5999/mcp"), null, second],
      ["what Cortex added, led elsewhere by the user since", cortex("https://board.example.com/mcp"), gone, second],
      ["a board elsewhere", cortex("https://board.example.com/mcp"), null, second],
      ["a command", cortex(null), null, second],
    ];
    for (const [why, before, ours, answer] of cases) {
      const t = setup(provider, [before, linear], { answers });
      const { ours: now } = await t.access.connect(provider, ours);
      const replaced = answer?.name === "cortex";
      const left = [...(replaced ? [] : [before]), linear, ...(answer ? [answer] : [])];
      expect({ why, ours: now, left: t.read() }).toEqual({ why, ours: answer, left });
    }
  });

  it("takes out what it added, and nothing the user changed since", async () => {
    const t = setup(provider, [linear, cortex(URL_NOW)]);
    expect(await t.access.disconnect(provider, added)).toEqual({ removed: true });
    expect(t.read()).toEqual([linear]);
    expect(await t.access.disconnect(provider, added)).toEqual({ removed: false });
    const moved = setup(provider, [cortex("https://board.example.com/mcp")]);
    expect(await moved.access.disconnect(provider, added)).toEqual({ removed: false });
    expect(moved.calls).toEqual([]);
  });

  it("leaves every entry the user has for the board, whichever comes first", async () => {
    const mine = { name: "my-board", url: URL_NOW };
    const second = cortex(`${URL_NOW}?key=mine`);
    for (const both of [
      [mine, second],
      [second, mine],
    ]) {
      const t = setup(provider, both, { answers: { "http://127.0.0.1:4318": INSTANCE } });
      expect(await t.access.connect(provider, null)).toEqual({ ours: null });
      expect(t.read()).toEqual(both);
      expect(t.calls).toEqual([]);
    }
  });

  it("answers with its own entry only: nothing of the user's address, which can carry a token", async () => {
    const kept = setup(provider, [cortex(URL_NOW)]);
    expect(await kept.access.connect(provider, added)).toEqual({ ours: added });
    expect(kept.calls).toEqual([]);
    for (const url of [`${URL_NOW}?key=s3cret`, URL_NOW.replace("//", "//me:s3cret@")]) {
      for (const ours of [null, added]) {
        const answer = await setup(provider, [cortex(url)]).access.connect(provider, ours);
        expect(answer).toEqual({ ours: null });
      }
    }
  });

  it("once stopped, changes nothing more and takes out only what its own command had added", async () => {
    const stale = { name: "cortex", url: "http://127.0.0.1:4999/mcp" };
    const mine = cortex(`${URL_NOW}?key=mine`);
    const stopped = new Error("stopped");
    /** Connects, stopped as `stopIn` runs; `during`: what the user's config holds once that command ends. */
    const stoppedIn = async (stopIn: "probe" | "remove" | "add", ours: BoardMcpEntry | null, during?: McpEntry[]) => {
      const job = new AbortController();
      const cli = setup(provider, [linear, ...(stopIn === "add" ? [] : [stale])]);
      const access = lasting({
        ...cli.deps,
        fetch: async () => {
          job.abort(stopped);
          return Response.json({ instanceId: INSTANCE });
        },
        run: async (exe, args, env) => {
          const result = await cli.run(exe, args, env);
          if (args[1] !== stopIn) return result;
          if (during) write(provider, cli.path, during);
          job.abort(stopped);
          return result;
        },
      });
      await expect(access.connect(provider, ours, job.signal)).rejects.toThrow("stopped");
      return { commands: cli.calls.map((call) => call[2]), left: cli.read() };
    };
    // Stopped while it waited its turn.
    const waiting = setup(provider, [linear, stale]);
    await expect(waiting.access.disconnect(provider, stale, AbortSignal.abort(stopped))).rejects.toThrow("stopped");
    expect([waiting.calls, waiting.read()]).toEqual([[], [linear, stale]]);
    // Asking whether this runner answers at another address is stopped too, and the answer changes nothing.
    expect(await stoppedIn("probe", null)).toEqual({ commands: [], left: [linear, stale] });
    expect(await stoppedIn("remove", stale)).toEqual({ commands: ["remove"], left: [linear] });
    expect(await stoppedIn("add", null)).toEqual({ commands: ["add", "remove"], left: [linear] });
    // The user edited the entry as the command ended: it is theirs now.
    expect(await stoppedIn("add", null, [linear, mine])).toEqual({ commands: ["add"], left: [linear, mine] });
  });

  it("leaves an entry the user added while its own command was refused, stopped or not", async () => {
    for (const url of [URL_NOW, `${URL_NOW}?key=mine`]) {
      for (const stop of [false, true]) {
        const mine = cortex(url);
        const job = new AbortController();
        const cli = setup(provider, [linear]);
        const access = lasting({
          ...cli.deps,
          run: async (_exe, args) => {
            cli.calls.push(args);
            write(provider, cli.path, [linear, mine]);
            if (stop) job.abort(new Error("stopped"));
            return { code: 1, stdout: "", stderr: "cortex already exists" };
          },
        });
        await expect(access.connect(provider, null, job.signal)).rejects.toThrow("cortex already exists");
        expect(cli.calls.map((args) => args[1])).toEqual(["add"]);
        expect(cli.read()).toEqual([linear, mine]);
      }
    }
  });

  it("leaves an entry the user edited, though it still leads to the board", async () => {
    for (const url of [`${URL_NOW}?key=mine`, URL_NOW.replace("127.0.0.1", "localhost")]) {
      const mine = cortex(url);
      const t = setup(provider, [linear, mine]);
      expect(await t.access.disconnect(provider, added)).toEqual({ removed: false });
      expect(await t.access.connect(provider, added)).toEqual({ ours: null });
      expect(t.read()).toEqual([linear, mine]);
      expect(t.calls).toEqual([]);
    }
  });
});

describe.each(["codex", "antigravity"] as const)("a board switched off in %s", (provider) => {
  const off = (name: string, url: string): McpEntry => ({ name, url, disabled: true });

  it("isn't counted, taken over or written over: Connect says to switch it on", async () => {
    const t = setup(provider, [off("cortex", URL_NOW), linear]);
    await expect(t.access.connect(provider, null)).rejects.toThrow(/has the board as "cortex", but it's switched off/);
    expect(t.calls).toEqual([]);
  });
});

describe("board access, beside the CLIs", () => {
  it("sees a name taken in Codex's config however it is written", async () => {
    for (const toml of [
      '[mcp_servers.cortex] # mine\nurl = "https://board.example.com/mcp"\n',
      `[mcp_servers.'cortex']\nurl = "https://board.example.com/mcp"\n`,
      '[mcp_servers]\ncortex = { url = "https://board.example.com/mcp" }\n',
    ]) {
      const t = setup("codex", [linear]);
      writeFileSync(t.path, toml);
      expect((await t.access.connect("codex", null)).ours?.name).toBe("cortex-2");
    }
    const t = setup("codex", [linear]);
    writeFileSync(t.path, "[mcp_servers.cortex\n");
    await expect(t.access.connect("codex", null)).rejects.toThrow("isn't valid TOML");
    expect(t.calls).toEqual([]);
  });

  it("changes nothing in a config it can't read", async () => {
    const t = setup("antigravity", [linear]);
    writeFileSync(t.path, "{ not json");
    await expect(t.access.connect("antigravity", null)).rejects.toThrow("isn't valid JSON");
    expect(t.calls).toEqual([]);
  });

  it("keeps the CLIs in the home the server was given, not the user's own", () => {
    const base = { PATH: "/bin", HOME: "/home/me", CLAUDE_CONFIG_DIR: "/home/me/.claude", CODEX_HOME: "/home/me/.c" };
    expect(homeEnvironment("/tmp/sandbox-home", base)).toEqual({
      PATH: "/bin",
      HOME: "/tmp/sandbox-home",
      USERPROFILE: "/tmp/sandbox-home",
    });
    expect(homeEnvironment(homedir(), base)).toEqual(base);
  });
});
