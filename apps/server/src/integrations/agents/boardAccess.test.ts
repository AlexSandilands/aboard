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

  it("adds it where there is no config yet", async () => {
    const t = setup(provider, []);
    expect(await t.access.connect(provider, null)).toEqual({ ours: added });
  });

  it("leaves a board that is registered already, whatever it is called", async () => {
    const mine = { name: "my-board", url: "http://localhost:4318/mcp/" };
    const t = setup(provider, [mine]);
    expect(await t.access.connect(provider, null)).toEqual({ ours: null });
    expect(t.calls).toEqual([]);
  });

  it("leaves our name on an address of this computer where nothing answers: that server may only be stopped", async () => {
    for (const theirs of [cortex("http://localhost:4418/mcp"), cortex("http://localhost:9000/some/other/tool")]) {
      const t = setup(provider, [theirs, linear]);
      const entry = { ...added, name: "cortex-2" };
      expect(await t.access.connect(provider, null)).toEqual({ ours: entry });
      expect(t.read()).toEqual([theirs, linear, entry]);
    }
  });

  it("replaces what Cortex added at an address that has gone", async () => {
    const ours = { name: "cortex", url: "http://127.0.0.1:4999/mcp" };
    const t = setup(provider, [ours, linear]);
    expect(await t.access.connect(provider, ours)).toEqual({ ours: added });
    expect(t.read()).toEqual([linear, added]);
  });

  it("replaces our name where this same runner answers at another address", async () => {
    const t = setup(provider, [cortex("http://127.0.0.1:4999/mcp")], {
      answers: { "http://127.0.0.1:4999": INSTANCE },
    });
    await t.access.connect(provider, null);
    expect(t.read()).toEqual([added]);
  });

  it("leaves our name on one board of this same runner, and goes in beside it", async () => {
    const one = cortex("http://127.0.0.1:4318/b/k3f9x2ab/mcp");
    const t = setup(provider, [one], { answers: { "http://127.0.0.1:4318": INSTANCE } });
    const entry = { ...added, name: "cortex-2" };
    expect(await t.access.connect(provider, null)).toEqual({ ours: entry });
    expect(t.read()).toEqual([one, entry]);
  });

  it("replaces what Cortex added before, under any name", async () => {
    const ours = { name: "cortex-2", url: "http://127.0.0.1:4999/mcp" };
    const t = setup(provider, [ours], { answers: { "http://127.0.0.1:4999": "somebody else" } });
    await t.access.connect(provider, ours);
    expect(t.read()).toEqual([added]);
  });

  it("leaves our name to another board, a server elsewhere and a command", async () => {
    const other = cortex("http://127.0.0.1:4999/mcp");
    const elsewhere = cortex("https://board.example.com/mcp");
    for (const theirs of [other, elsewhere, cortex(null)]) {
      const t = setup(provider, [theirs], { answers: { "http://127.0.0.1:4999": "another runner" } });
      expect(await t.access.connect(provider, null)).toEqual({ ours: { ...added, name: "cortex-2" } });
      expect(t.read()).toEqual([theirs, { ...added, name: "cortex-2" }]);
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

  it("runs nothing for a job that was stopped while it waited its turn", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const busy = setup(provider, [], { run: () => held.then(() => ({ code: 1, stdout: "", stderr: "no" })) });
    const first = busy.access.connect(provider, null);
    const stale = { name: "cortex", url: "http://127.0.0.1:4999/mcp" };
    const t = setup(provider, [stale]);
    const job = new AbortController();
    const waiting = [t.access.connect(provider, stale, job.signal), t.access.disconnect(provider, stale, job.signal)];
    const settled = Promise.allSettled([first, ...waiting]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    job.abort(new Error("stopped"));
    finish();
    expect((await settled).slice(1)).toEqual([
      { status: "rejected", reason: new Error("stopped") },
      { status: "rejected", reason: new Error("stopped") },
    ]);
    expect(t.calls).toEqual([]);
    expect(t.read()).toEqual([stale]);
  });

  it("adds nothing once stopped, and takes out what a command it was stopped in had added", async () => {
    const stale = { name: "cortex", url: "http://127.0.0.1:4999/mcp" };
    for (const [stopIn, entries, after] of [
      ["remove", [linear, stale], [linear]],
      ["add", [linear], [linear]],
    ] as const) {
      const job = new AbortController();
      const cli = setup(provider, [...entries]);
      const run = cli.run;
      const access = lasting({
        ...cli.deps,
        run: async (...args) => {
          const result = await run(...args);
          if (args[1][1] === stopIn) job.abort(new Error("stopped"));
          return result;
        },
      });
      await expect(access.connect(provider, stale, job.signal)).rejects.toThrow("stopped");
      expect(cli.read()).toEqual(after);
      expect(cli.calls.map((call) => call[2])).toEqual(stopIn === "add" ? ["add", "remove"] : ["remove"]);
    }
  });

  it("stops the question to another address too, and changes nothing on its answer", async () => {
    const job = new AbortController();
    const old = cortex("http://127.0.0.1:4999/mcp");
    let probeStopped: boolean | undefined;
    const t = setup(provider, [old], {
      fetch: async (_url, init) => {
        job.abort(new Error("stopped"));
        probeStopped = init?.signal?.aborted;
        return Response.json({ instanceId: INSTANCE });
      },
    });
    await expect(t.access.connect(provider, null, job.signal)).rejects.toThrow("stopped");
    expect(probeStopped).toBe(true);
    expect(t.calls).toEqual([]);
    expect(t.read()).toEqual([old]);
  });

  it("leaves an entry the user added while it ran, stopped or not", async () => {
    for (const url of [URL_NOW, `${URL_NOW}?key=mine`]) {
      for (const stopped of [false, true]) {
        const mine = cortex(url);
        const job = new AbortController();
        const cli = setup(provider, [linear]);
        const access = lasting({
          ...cli.deps,
          run: async (_exe, args) => {
            cli.calls.push(args);
            write(provider, cli.path, [linear, mine]);
            if (stopped) job.abort(new Error("stopped"));
            return { code: 1, stdout: "", stderr: "cortex already exists" };
          },
        });
        await expect(access.connect(provider, null, job.signal)).rejects.toThrow("cortex already exists");
        expect(cli.calls.map((args) => args[1])).toEqual(["add"]);
        expect(cli.read()).toEqual([linear, mine]);
      }
    }
  });

  it("takes out only exactly what it added when it was stopped", async () => {
    const mine = cortex(`${URL_NOW}?key=mine`);
    const job = new AbortController();
    const cli = setup(provider, [linear]);
    const access = lasting({
      ...cli.deps,
      run: async (_exe, args) => {
        cli.calls.push(args);
        write(provider, cli.path, [linear, mine]);
        job.abort(new Error("stopped"));
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(access.connect(provider, null, job.signal)).rejects.toThrow("stopped");
    expect(cli.calls).toHaveLength(1);
    expect(cli.read()).toEqual([linear, mine]);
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

  it("says what the command said when it fails", async () => {
    const t = setup(provider, [], { run: async () => ({ code: 1, stdout: "", stderr: "disk full\n" }) });
    await expect(t.access.connect(provider, null)).rejects.toThrow(/mcp add .*cortex.*` failed: disk full$/);
  });

  it("fails when the command said it worked and the config doesn't have it", async () => {
    const t = setup(provider, [], { run: async () => ({ code: 0, stdout: "", stderr: "" }) });
    await expect(t.access.connect(provider, null)).rejects.toThrow("its config doesn't list it");
  });

  it("runs the CLI at the path set for the machine: a Windows shim in a folder with a space", async () => {
    const t = setup(provider, [], { platform: () => "win32", env: () => ({ PATHEXT: ".EXE;.CMD", PATH: "" }) });
    const shim = join(t.home, "Program Files", "cli.CMD");
    mkdirSync(dirname(shim));
    writeFileSync(shim, "");
    const access = lasting({
      mcpUrl: () => URL_NOW,
      instanceId: INSTANCE,
      userHome: t.home,
      env: () => ({ PATHEXT: ".EXE;.CMD", PATH: "" }),
      platform: () => "win32",
      cliFor: () => shim.slice(0, -4),
      fetch: async () => Response.json({}),
      run: async (exe, args) => {
        t.calls.push([exe, ...args]);
        write(provider, t.path, [added]);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await access.connect(provider, null);
    expect(t.calls[0]![0]).toBe(shim);
    await expect(t.access.disconnect(provider, added)).rejects.toThrow("isn't installed here");
  });
});

describe.each(["codex", "antigravity"] as const)("a board switched off in %s", (provider) => {
  const off = (name: string, url: string): McpEntry => ({ name, url, disabled: true });

  it("isn't counted, taken over or written over: Connect says to switch it on", async () => {
    const t = setup(provider, [off("cortex", URL_NOW), linear]);
    await expect(t.access.connect(provider, null)).rejects.toThrow(/has the board as "cortex", but it's switched off/);
    expect(t.calls).toEqual([]);
  });

  it("is passed over for one that is on", async () => {
    const mine = { name: "my-board", url: URL_NOW };
    const t = setup(provider, [off("cortex", URL_NOW), mine]);
    expect(await t.access.connect(provider, null)).toEqual({ ours: null });
  });

  it("stays as it is at another address of this runner", async () => {
    const old = off("cortex", "http://127.0.0.1:4999/mcp");
    const t = setup(provider, [old], { answers: { "http://127.0.0.1:4999": INSTANCE } });
    await t.access.connect(provider, null);
    expect(t.read()).toEqual([old, { ...added, name: "cortex-2" }]);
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

  it("doesn't count an entry of one project's", async () => {
    const t = setup("claude-code", [linear]);
    writeFileSync(
      t.path,
      JSON.stringify({ projects: { "/code/app": { mcpServers: { cortex: { url: URL_NOW } } } }, mcpServers: {} }),
    );
    expect((await t.access.connect("claude-code", null)).ours).toEqual(added);
  });

  it("runs commands one at a time", async () => {
    let running = 0;
    let most = 0;
    const slow: BoardAccessDeps["run"] = async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return { code: 1, stdout: "", stderr: "no" };
    };
    const a = setup("codex", [], { run: slow });
    const b = setup("antigravity", [], { run: slow });
    await Promise.allSettled([a.access.connect("codex", null), b.access.connect("antigravity", null)]);
    expect(most).toBe(1);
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
