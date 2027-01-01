import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND, type AgentHarness, type ProviderId } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { IntegrationOverrides } from "../../integrations/deps.ts";
import { codexMcpEntries, mcpConfigPath, mcpEntriesOf, type McpEntry } from "../../integrations/agents/providers.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

// Switching a provider on puts the board in its CLI on each machine that has it, and off takes out what Cortex added
// (docs/features/mcp.md#board-access). The runner is the real one; only the CLIs are fakes that edit its temp home.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

const COMMANDS: Record<string, AgentHarness> = { claude: "claude-code", codex: "codex", agy: "antigravity" };

/** A machine's home with the CLIs named installed, and what running their `mcp add` and `mcp remove` does there. */
function fakeMachine(installed: string[]) {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-board-access-`));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  mkdirSync(bin);
  const install = (cli: string) => writeFileSync(join(bin, cli), "");
  installed.forEach(install);
  const env = { PATH: bin };
  const pathOf = (provider: AgentHarness) => mcpConfigPath(provider, home, {});
  const entries = (provider: AgentHarness): McpEntry[] => {
    if (!existsSync(pathOf(provider))) return [];
    const text = readFileSync(pathOf(provider), "utf8");
    return provider === "codex" ? codexMcpEntries(text) : mcpEntriesOf(JSON.parse(text));
  };
  const write = (provider: AgentHarness, list: McpEntry[]) => {
    mkdirSync(dirname(pathOf(provider)), { recursive: true });
    const text =
      provider === "codex"
        ? list
            .map((e) => `[mcp_servers.${e.name}]\nurl = "${e.url}"\n${e.disabled ? "enabled = false\n" : ""}`)
            .join("\n")
        : JSON.stringify({
            mcpServers: Object.fromEntries(
              list.map((e) => [e.name, { url: e.url, ...(e.disabled ? { disabled: true } : {}) }]),
            ),
          });
    writeFileSync(pathOf(provider), text);
  };
  /** `project`: a server the home folder's own `.mcp.json` names, which `claude mcp list` also lists from there. */
  const state = {
    fail: null as string | null,
    project: null as McpEntry | null,
    ran: [] as string[],
    exes: [] as string[],
  };
  const cliOf = (exe: string) => exe.replace(/\\/g, "/").split("/").at(-1)!;
  const integrations: IntegrationOverrides = {
    terminalHost: () => ({ env, platform: "linux" }) as never,
    providerProbes: {
      resolve: (command) => (existsSync(join(bin, command)) ? join(bin, command) : null),
      version: async () => "1.0.0",
      claudeMcp: async (_exe, args) =>
        args[1] === "list"
          ? [...(state.project ? [state.project] : []), ...entries("claude-code")]
              .map((e) => `${e.name}: ${e.url} (HTTP) - ✓ Connected`)
              .join("\n")
          : args[2] === state.project?.name
            ? "  Scope: Project config (shared via .mcp.json)"
            : "  Scope: User config",
      mtime: () => 1,
    },
    boardAccessRun: async (exe, args) => {
      const provider = COMMANDS[cliOf(exe)]!;
      state.exes.push(exe);
      state.ran.push(`${cliOf(exe)} ${args[1]}`);
      if (state.fail) return { code: 1, stdout: "", stderr: state.fail };
      const name = args[1] === "remove" ? args.at(-1)! : "cortex";
      const others = entries(provider).filter((e) => e.name !== name);
      const url = args.find((a) => a.startsWith("http://"));
      write(provider, url ? [...others, { name, url }] : others);
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { home, install, entries, write, state, integrations };
}

async function pair(installed = ["claude", "codex", "agy"]) {
  const engine = fakeMachine(installed);
  const made = await createBoardAndRunner({ runnerUserHome: engine.home, runner: engine.integrations });
  cleanups.push(made.stop);
  const access = made.board.integrations.boardAccess;
  const tick = (minutes: number) => (made.clock.now = new Date(made.clock.now.getTime() + minutes * 60_000));
  const read = () => made.board.integrations.machineProviders.read({ parts: ["providers"], refresh: true });
  await read();
  const on = (...ids: ProviderId[]) =>
    made.board.services.settings.update({ providers: ids.map((id) => ({ id, enabled: true, cliPath: null })) });
  const settle = async () => {
    access.changed();
    await access.idle();
  };
  const stateOf = (provider: ProviderId, machineId = made.machine.id) =>
    access
      .list()
      .find((m) => m.machineId === machineId)!
      .providers.find((p) => p.provider === provider)!;
  /** The machine as one that was there before Cortex connected what joins. */
  const forget = () => made.board.db.exec("DELETE FROM settings WHERE key = 'boardAccessJoined'");
  return { ...made, forget, engine, access, tick, read, on, settle, stateOf };
}

const names = (entries: McpEntry[]) => entries.map((e) => e.name);

describe("board access", () => {
  it("adds the board where a provider is switched on and takes out only what it added", async () => {
    const t = await pair();
    const url = t.stateOf("codex").command!.split(" ").at(-1)!;
    const linear = { name: "linear", url: "https://mcp.linear.app/mcp" };
    const mine = { name: "mine", url };
    // Two CLIs with a server of the user's own beside it, and one where the user has the board already.
    t.engine.write("claude-code", [linear]);
    t.engine.write("antigravity", [linear]);
    t.engine.write("codex", [mine]);
    t.on("claude-code", "codex", "antigravity");
    await t.settle();
    for (const provider of ["claude-code", "codex", "antigravity"] as const) {
      expect([provider, t.stateOf(provider).state]).toEqual([provider, "connected"]);
    }
    expect(names(t.engine.entries("claude-code"))).toEqual(["linear", "cortex"]);
    expect(names(t.engine.entries("antigravity"))).toEqual(["linear", "cortex"]);
    expect(t.engine.entries("codex")).toEqual([mine]);

    // The same on a machine that joins: the board the user has there stays theirs.
    const shuttle = fakeMachine(["claude", "codex"]);
    shuttle.write("codex", [mine]);
    const { machine } = await t.addRunner("shuttle", { userHome: shuttle.home, integrations: shuttle.integrations });
    await t.read();
    t.access.connected(machine.id);
    await t.access.idle();
    expect(names(shuttle.entries("claude-code"))).toEqual(["cortex"]);
    expect(names(shuttle.entries("codex"))).toEqual(["mine"]);

    // What the user takes out stays out, until they ask for it with Connect.
    t.engine.write("claude-code", [linear]);
    t.tick(60);
    await t.read();
    t.access.connected(t.machine.id);
    await t.settle();
    expect(t.stateOf("claude-code").state).toBe("not-connected");
    expect(t.engine.entries("claude-code")).toEqual([linear]);
    await t.access.connect(t.machine.id, "claude-code");
    expect(names(t.engine.entries("claude-code"))).toEqual(["linear", "cortex"]);

    t.on();
    await t.settle();
    expect(t.engine.entries("claude-code")).toEqual([linear]);
    expect(t.engine.entries("antigravity")).toEqual([linear]);
    expect(t.engine.entries("codex")).toEqual([mine]);
    expect(names(shuttle.entries("codex"))).toEqual(["mine"]);
    expect(shuttle.entries("claude-code")).toEqual([]);
  });

  it("doesn't connect a provider that was on before Cortex did this by itself", async () => {
    const t = await pair();
    // As the update finds it: on, and never switched on since.
    t.on("codex");
    t.forget();
    t.board.db.exec("DELETE FROM settings WHERE key = 'boardAccessAuto'");
    await t.settle();
    expect(t.stateOf("codex").state).toBe("not-connected");
    await t.access.connect(t.machine.id, "codex");
    expect(t.stateOf("codex").state).toBe("connected");
  });

  it("keeps the entry as Cortex's when the switch goes off and on while taking it out fails", async () => {
    const t = await pair();
    t.on("codex");
    await t.settle();
    t.engine.state.fail = "locked";
    t.on();
    await t.settle();
    t.engine.state.fail = null;
    t.on("codex");
    await t.settle();
    expect(names(t.engine.entries("codex"))).toEqual(["cortex"]);
    t.on();
    await t.settle();
    expect(t.engine.entries("codex")).toEqual([]);
  });
});
