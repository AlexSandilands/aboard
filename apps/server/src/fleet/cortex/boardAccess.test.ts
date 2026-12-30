import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BRAND,
  FLEET_SETTINGS_PATH,
  heldForUpdateReason,
  SETUP_PATH,
  type AgentHarness,
  type ProviderId,
  type SetupStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegrationOverrides } from "../../integrations/deps.ts";
import { codexMcpEntries, mcpConfigPath, mcpEntriesOf, type McpEntry } from "../../integrations/agents/providers.ts";
import { autoAfter } from "../../services/access/boardAccess.ts";
import { signInBrowser } from "../../test/signIn.ts";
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
  return { ...made, engine, access, tick, read, on, settle, stateOf };
}

const names = (entries: McpEntry[]) => entries.map((e) => e.name);

describe("board access", () => {
  it("lists a machine that a new install took the place of, connects it, and counts it as set up", async () => {
    const t = await pair();
    const next = fakeMachine(["codex"]);
    await t.replaceMachine({ userHome: next.home, integrations: next.integrations });
    await t.read();
    t.on("codex");
    await t.settle();

    expect(t.access.list().map((m) => m.machineId)).toEqual([t.machine.id]);
    expect(t.stateOf("codex")).toMatchObject({ state: "connected", error: null });
    expect(names(next.entries("codex"))).toEqual(["cortex"]);
    const owner = await signInBrowser(t.board);
    const setup = (await (await owner.request(SETUP_PATH)).json()) as SetupStatus;
    expect(setup.agents).toBe("done");
  });

  it("goes by nothing the old install said once a new one takes its place", async () => {
    const t = await pair(["codex"]);
    t.on("codex");
    await t.settle();
    expect(t.stateOf("codex").state).toBe("connected");
    const next = fakeMachine([]);
    await t.replaceMachine({ userHome: next.home, integrations: next.integrations });
    const taskless = vi.spyOn(t.board.integrations.remoteWork, "taskless");

    // Before the new install is read.
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(t.stateOf("codex").state).toBe("absent");
    expect(taskless).not.toHaveBeenCalled();
    const owner = await signInBrowser(t.board);
    const setup = (await (await owner.request(SETUP_PATH)).json()) as SetupStatus;
    expect(setup.agents).toBe("unknown");
  });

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
    t.board.db.exec("DELETE FROM settings WHERE key = 'boardAccessAuto'");
    await t.settle();
    expect(t.stateOf("codex").state).toBe("not-connected");
    await t.access.connect(t.machine.id, "codex");
    expect(t.stateOf("codex").state).toBe("connected");
  });

  it("reaches a machine that was away when it comes back, both ways", async () => {
    const t = await pair();
    await t.link(false);
    t.on("codex");
    await t.settle();
    expect(t.engine.entries("codex")).toEqual([]);
    await t.link(true);
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(names(t.engine.entries("codex"))).toEqual(["cortex"]);
    await t.link(false);
    t.on();
    await t.settle();
    await t.link(true);
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(t.engine.entries("codex")).toEqual([]);
  });

  it("changes nothing on a machine that waits for Cortex to update, and does it once it is let go", async () => {
    const t = await pair();
    t.on("claude-code");
    await t.settle();
    const ran = t.engine.state.ran.length;
    const held = vi.spyOn(t.board.services.fleet, "heldForUpdate").mockReturnValue(true);
    const refused = { code: "CONFLICT", message: heldForUpdateReason("engine") };
    await expect(t.access.connect(t.machine.id, "claude-code")).rejects.toMatchObject(refused);
    t.on("codex");
    await t.settle();
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(t.engine.state.ran).toHaveLength(ran);
    expect(t.stateOf("codex")).toMatchObject({ state: "not-connected", error: null });
    held.mockReturnValue(false);
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(names(t.engine.entries("codex"))).toEqual(["cortex"]);
    expect(t.engine.entries("claude-code")).toEqual([]);
  });

  it("keeps nothing of a change that the hold came before", async () => {
    const t = await pair();
    // Held between the look and the send.
    const held = vi.spyOn(t.board.services.fleet, "heldForUpdate").mockReturnValueOnce(false).mockReturnValue(true);
    t.on("codex");
    await t.settle();
    expect(t.engine.state.ran).toEqual([]);
    expect(t.stateOf("codex")).toMatchObject({ state: "not-connected", error: null });
    held.mockReturnValue(false);
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(t.stateOf("codex").state).toBe("connected");
  });

  it("connects a machine that joins later, and a CLI installed later", async () => {
    const t = await pair(["claude"]);
    t.on("claude-code", "codex");
    await t.settle();
    expect(t.stateOf("codex").state).toBe("absent");
    t.engine.install("codex");
    t.tick(1);
    await t.read();
    t.access.changed(t.machine.id);
    await t.access.idle();
    expect(names(t.engine.entries("codex"))).toEqual(["cortex"]);

    const shuttle = fakeMachine(["codex"]);
    const { machine } = await t.addRunner("shuttle", { userHome: shuttle.home, integrations: shuttle.integrations });
    await t.read();
    t.access.connected(machine.id);
    await t.access.idle();
    expect(names(shuttle.entries("codex"))).toEqual(["cortex"]);
    expect(t.stateOf("claude-code", machine.id).state).toBe("absent");
  });

  it("keeps what the command said when it fails, and tries again once it connects a while later", async () => {
    const t = await pair();
    t.engine.state.fail = "disk full";
    t.on("codex");
    await t.settle();
    expect(t.stateOf("codex")).toMatchObject({ state: "failed", error: expect.stringContaining("disk full") });
    t.engine.state.fail = null;
    t.access.connected(t.machine.id);
    await t.settle();
    expect(t.stateOf("codex").state).toBe("failed");
    t.tick(31);
    t.access.connected(t.machine.id);
    await t.access.idle();
    expect(t.stateOf("codex")).toMatchObject({ state: "connected", error: null });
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

  it("suggests a command under a free name, and says when it can't tell", async () => {
    const t = await pair();
    t.engine.write("codex", [{ name: "cortex", url: "https://ai.example.com/mcp" }]);
    await t.read();
    expect(t.stateOf("codex")).toMatchObject({ nameUnchecked: false });
    expect(t.stateOf("codex").command).toMatch(/ cortex-2 /);
    expect(t.stateOf("antigravity").command).toMatch(/ cortex /);
    // A machine from before it said which names are free.
    const { id } = t.machine;
    const part = t.board.services.fleet.report(id).providers!;
    if (!part.ok) throw new Error(part.error);
    const older = part.value.providers.map((p) => {
      if (!p.mcp) return p;
      const { freeName: _freeName, ...mcp } = p.mcp;
      return { ...p, mcp };
    });
    t.board.services.fleet.storeReport(id, { providers: { ...part, value: { ...part.value, providers: older } } });
    expect(t.stateOf("codex")).toMatchObject({ nameUnchecked: true, command: expect.stringMatching(/ cortex /) });
  });

  it.each(["codex", "antigravity"] as const)("doesn't call a board switched off in %s connected", async (provider) => {
    const t = await pair();
    const url = t.stateOf("codex").command!.split(" ").at(-1)!;
    t.engine.write(provider, [{ name: "cortex", url, disabled: true }]);
    await t.read();
    expect(t.stateOf(provider)).toMatchObject({
      state: "not-connected",
      error: expect.stringContaining("switched off there"),
      command: null,
    });
    t.on(provider);
    await t.settle();
    expect(t.stateOf(provider)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("switched off there"),
    });
    // Never Cortex's, so switching the provider off leaves it.
    t.on();
    await t.settle();
    expect(t.engine.entries(provider)).toEqual([{ name: "cortex", url, disabled: true }]);
    expect(t.engine.state.ran).toEqual([]);
  });

  it("connects and disconnects with the CLI path set now, once the machine has it", async () => {
    const t = await pair(["codex"]);
    const moved = join(t.engine.home, "elsewhere", "codex");
    mkdirSync(dirname(moved));
    writeFileSync(moved, "");
    t.on("codex");
    await t.settle();
    expect(t.engine.state.exes).toEqual([join(t.engine.home, "bin", "codex")]);
    // Set while its settings are slow to arrive: nothing may run by the path from before.
    t.net.arriving = async (path) => {
      if (path === FLEET_SETTINGS_PATH) await new Promise((r) => setTimeout(r, 30));
    };
    t.board.services.fleet.setCliPath(t.machine.id, "codex", moved);
    t.engine.write("codex", []);
    await t.access.connect(t.machine.id, "codex");
    t.board.services.settings.update({ providers: [{ id: "codex", enabled: false, cliPath: null }] });
    await t.settle();
    expect(t.engine.state.exes.slice(1)).toEqual([moved, moved]);
  });

  it("asks nothing of a machine its settings don't reach, and says why", async () => {
    const t = await pair(["codex"]);
    t.net.rewrite = (path, res) =>
      path === FLEET_SETTINGS_PATH ? Response.json({ error: { message: "no" } }, { status: 500 }) : res;
    t.board.services.fleet.setCliPath(t.machine.id, "codex", "/opt/codex");
    t.on("codex");
    await t.settle();
    expect(t.stateOf("codex")).toMatchObject({ state: "failed", error: expect.stringContaining("board's settings") });
    expect(t.engine.state.ran).toEqual([]);
  });

  it("asks nothing of an older machine, which says it needs an update", async () => {
    const t = await pair();
    t.net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "boardAccess") });
    };
    await t.link(false);
    await t.link(true);
    t.on("codex");
    await t.settle();
    expect(t.access.list()[0]!.needsUpdate).toBe(true);
    expect(t.engine.state.ran).toEqual([]);
    await expect(t.access.connect(t.machine.id, "codex")).rejects.toThrow("update it first");
  });

  it("answers the page and the button over the API", async () => {
    const t = await pair();
    t.on("codex", "t3-code");
    await t.settle();
    const list = await t.board.request("/api/fleet/board-access");
    expect(await list.json()).toEqual(t.access.list());
    const owner = await signInBrowser(t.board);
    const post = (id: string) => owner.request(`/api/fleet/${t.machine.id}/providers/${id}/board`, { method: "POST" });
    expect((await post("codex")).status).toBe(200);
    expect(await (await post("t3-code")).json()).toMatchObject({ error: { code: "VALIDATION" } });
    expect(await (await post("antigravity")).json()).toMatchObject({ error: { code: "CONFLICT" } });
    expect((await post("nonsense")).status).toBe(404);
  });
});

describe("autoAfter", () => {
  const list = (...ids: ProviderId[]) => ({ providers: ids.map((id) => ({ id, enabled: true, cliPath: null })) });

  it("adds what was switched on, drops what was switched off and leaves out what was on already", () => {
    expect(autoAfter(undefined, list("codex"), list("codex", "claude-code"))).toEqual(["claude-code"]);
    expect(autoAfter(["claude-code"], list("claude-code"), list("claude-code"))).toEqual(["claude-code"]);
    expect(autoAfter(["claude-code"], list("claude-code"), list())).toEqual([]);
    // Off and on again: Cortex connects it from then on.
    expect(autoAfter([], list(), list("codex"))).toEqual(["codex"]);
  });
});
