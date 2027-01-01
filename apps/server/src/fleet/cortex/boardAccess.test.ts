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
  it.each(["claude-code", "codex", "antigravity"] as const)(
    "connects %s when it is switched on, and takes it out when it is switched off",
    async (provider) => {
      const t = await pair();
      t.engine.write(provider, [{ name: "linear", url: "https://mcp.linear.app/mcp" }]);
      t.on(provider);
      t.access.changed();
      expect(t.stateOf(provider).state).toBe("connecting");
      await t.access.idle();
      expect(names(t.engine.entries(provider))).toEqual(["linear", "cortex"]);
      expect(t.stateOf(provider)).toMatchObject({ state: "connected", error: null });
      expect(t.stateOf(provider).command).toContain("mcp add");
      expect(t.board.events).toContainEqual({ type: "fleet.changed" });
      t.on();
      await t.settle();
      expect(names(t.engine.entries(provider))).toEqual(["linear"]);
    },
  );

  it("offers Connect where only a project's own file names the board, and takes the user's entry beside it", async () => {
    const t = await pair();
    // Switched on before Cortex connected by itself, so only the button does.
    const url = t.stateOf("codex").command!.split(" ").at(-1)!;
    t.engine.state.project = { name: "shared", url };
    await t.read();
    expect(t.stateOf("claude-code")).toMatchObject({ state: "not-connected", name: null });
    expect(t.stateOf("claude-code").command).toContain("mcp add");
    t.engine.write("claude-code", [{ name: "mine", url }]);
    await t.read();
    expect(t.stateOf("claude-code")).toMatchObject({ state: "connected", name: "mine" });
  });

  it("leaves an entry the user made when the provider is switched off", async () => {
    const t = await pair();
    const mine = {
      name: "my-board",
      url: t.board.integrations.boardAccess.list()[0]!.providers[1]!.command!.split(" ").at(-1)!,
    };
    t.engine.write("codex", [mine]);
    t.on("codex");
    await t.settle();
    expect(t.stateOf("codex").state).toBe("connected");
    expect(t.engine.state.ran).toEqual([]);
    t.on();
    await t.settle();
    expect(t.engine.entries("codex")).toEqual([mine]);
  });

  it("connects once: a board the user took out stays out until Connect", async () => {
    const t = await pair();
    t.on("codex");
    await t.settle();
    t.engine.write("codex", []);
    t.tick(60);
    await t.read();
    t.access.connected(t.machine.id);
    await t.settle();
    expect(t.stateOf("codex").state).toBe("not-connected");
    expect(t.engine.entries("codex")).toEqual([]);
    const view = await t.access.connect(t.machine.id, "codex");
    expect(view.providers.find((p) => p.provider === "codex")!.state).toBe("connected");
    expect(names(t.engine.entries("codex"))).toEqual(["cortex"]);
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

  /** `providers` on since before Cortex connected them by itself, as the update finds them. */
  const wereOn = async (t: Awaited<ReturnType<typeof pair>>, ...providers: ProviderId[]) => {
    t.forget();
    t.on(...providers);
    t.board.db.exec("DELETE FROM settings WHERE key = 'boardAccessAuto'");
    await t.settle();
  };
  const joinShuttle = async (t: Awaited<ReturnType<typeof pair>>, shuttle: ReturnType<typeof fakeMachine>) => {
    const { machine } = await t.addRunner("shuttle", { userHome: shuttle.home, integrations: shuttle.integrations });
    const arrive = async () => {
      await t.read();
      t.access.connected(machine.id);
      await t.access.idle();
    };
    return { machine, arrive };
  };

  it("keeps the entry the user already has on a machine that joins", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    const shuttle = fakeMachine(["codex"]);
    const { machine, arrive } = await joinShuttle(t, shuttle);
    await t.read();
    const mine = { name: "mine", url: t.stateOf("codex", machine.id).command!.split(" ").at(-1)! };
    shuttle.write("codex", [mine]);
    await arrive();
    expect(shuttle.entries("codex")).toEqual([mine]);
    expect(t.stateOf("codex", machine.id)).toMatchObject({ state: "connected", name: "mine", attention: [] });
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
