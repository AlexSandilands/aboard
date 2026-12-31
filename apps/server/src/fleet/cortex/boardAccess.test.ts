import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BRAND,
  FLEET_SETTINGS_PATH,
  heldForUpdateReason,
  SETUP_PATH,
  remindsOf,
  type AgentHarness,
  type ProviderAttention,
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
  /** The machine as one that was there before Cortex connected what joins. */
  const forget = () => made.board.db.exec("DELETE FROM settings WHERE key = 'boardAccessJoined'");
  return { ...made, forget, engine, access, tick, read, on, settle, stateOf };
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
    t.forget();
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

  it("connects every provider that was on already where a machine joins, a CLI installed later too, and no other", async () => {
    const t = await pair();
    await wereOn(t, "claude-code", "codex");
    const shuttle = fakeMachine(["claude", "agy"]);
    const { machine, arrive } = await joinShuttle(t, shuttle);
    await arrive();
    expect(names(shuttle.entries("claude-code"))).toEqual(["cortex"]);
    expect(shuttle.entries("antigravity")).toEqual([]);
    shuttle.install("codex");
    t.tick(1);
    await arrive();
    expect(names(shuttle.entries("codex"))).toEqual(["cortex"]);
    // The one that was there stays as it is.
    expect(t.engine.state.ran).toEqual([]);
    // Taken out by hand: only Connect puts it back.
    shuttle.write("codex", []);
    t.tick(60);
    await arrive();
    expect(t.stateOf("codex", machine.id)).toMatchObject({ state: "not-connected", attention: ["board"] });
  });

  it("connects a new install that takes an old machine's place as one that joins", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    const next = fakeMachine(["codex"]);
    await t.replaceMachine({ userHome: next.home, integrations: next.integrations });
    await t.read();
    await t.settle();
    expect(names(next.entries("codex"))).toEqual(["cortex"]);
  });

  it("connects a machine that joins while Cortex waits to update once it is let go", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    const held = vi.spyOn(t.board.services.fleet, "heldForUpdate").mockReturnValue(true);
    const shuttle = fakeMachine(["codex"]);
    const { arrive } = await joinShuttle(t, shuttle);
    await arrive();
    expect(shuttle.state.ran).toEqual([]);
    held.mockReturnValue(false);
    await arrive();
    expect(names(shuttle.entries("codex"))).toEqual(["cortex"]);
  });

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

  it("tries again what failed as a machine joined", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    const shuttle = fakeMachine(["codex"]);
    shuttle.state.fail = "disk full";
    const { machine, arrive } = await joinShuttle(t, shuttle);
    await arrive();
    expect(t.stateOf("codex", machine.id)).toMatchObject({ state: "failed", attention: ["board"] });
    shuttle.state.fail = null;
    t.tick(31);
    await arrive();
    expect(t.stateOf("codex", machine.id)).toMatchObject({ state: "connected", attention: [] });
  });

  it("wants attention for a provider that is on, there and not right, until it is", async () => {
    const t = await pair(["codex", "claude"]);
    expect(t.stateOf("codex").attention).toEqual([]);
    await wereOn(t, "codex", "antigravity");
    expect(t.stateOf("codex")).toMatchObject({ attention: ["board"], quiet: [] });
    // Not installed, and switched off.
    expect(t.stateOf("antigravity").attention).toEqual([]);
    expect(t.stateOf("claude-code")).toMatchObject({ state: "not-connected", attention: [] });
    // A path set for it that leads nowhere.
    t.board.services.fleet.setCliPath(t.machine.id, "antigravity", "/opt/agy");
    expect(t.stateOf("antigravity").attention).toEqual(["cli"]);
    // Signed out comes before the board, which is missing all the same.
    const machines = t.board.services.fleet.list();
    const logins = [{ name: "codex" as const, state: "logged-out" as const, detail: null }];
    const signedOut = vi
      .spyOn(t.board.services.fleet, "list")
      .mockImplementation(() => machines.map((m) => ({ ...m, logins })));
    expect(t.stateOf("codex").attention).toEqual(["login", "board"]);
    signedOut.mockRestore();
    await t.link(false);
    expect(t.stateOf("codex").attention).toEqual([]);
    await t.link(true);
    expect(t.stateOf("codex").attention).toEqual(["board"]);
    await t.access.connect(t.machine.id, "codex");
    expect(t.stateOf("codex").attention).toEqual([]);
  });

  it("wants no attention on a machine that hasn't answered yet", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    vi.spyOn(t.board.services.fleet, "report").mockReturnValue({});
    expect(t.stateOf("codex")).toMatchObject({ state: "absent", attention: [] });
  });

  it("is quiet where the user said so, for that machine and provider, until Connect", async () => {
    const t = await pair();
    await wereOn(t, "codex", "claude-code");
    const owner = await signInBrowser(t.board);
    const quiet = (id: string, on: boolean) =>
      owner.request(`/api/fleet/${t.machine.id}/providers/${id}/board`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trouble: "board", quiet: on }),
      });
    t.board.events.length = 0;
    expect(await (await quiet("codex", true)).json()).toEqual(t.access.list()[0]);
    expect(t.board.events).toContainEqual({ type: "fleet.changed" });
    expect(t.stateOf("codex")).toMatchObject({ attention: ["board"], quiet: ["board"] });
    expect(t.stateOf("claude-code").quiet).toEqual([]);
    await quiet("codex", false);
    expect(t.stateOf("codex").quiet).toEqual([]);
    await quiet("codex", true);
    await t.access.connect(t.machine.id, "codex");
    expect(t.stateOf("codex")).toMatchObject({ attention: [], quiet: [] });
    expect((await quiet("t3-code", true)).status).toBe(400);
  });

  it("is quiet about what the user silenced only, until the provider is fine again", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    t.access.setQuiet(t.machine.id, "codex", { trouble: "board", quiet: true });
    t.access.forgetQuiet();
    expect(t.stateOf("codex")).toMatchObject({ attention: ["board"], quiet: ["board"] });
    // Signed out as well is news.
    const machines = t.board.services.fleet.list();
    const logins = [{ name: "codex" as const, state: "logged-out" as const, detail: null }];
    const signedOut = vi
      .spyOn(t.board.services.fleet, "list")
      .mockImplementation(() => machines.map((m) => ({ ...m, logins })));
    expect(t.stateOf("codex")).toMatchObject({ attention: ["login", "board"], quiet: ["board"] });
    expect(remindsOf(t.stateOf("codex"))).toBe("login");
    signedOut.mockRestore();
    // The user adds the board there by hand, and later takes it out.
    const url = t.stateOf("codex").command!.split(" ").at(-1)!;
    t.engine.write("codex", [{ name: "cortex", url }]);
    await t.read();
    t.access.forgetQuiet();
    expect(t.stateOf("codex")).toMatchObject({ state: "connected", quiet: [] });
    t.engine.write("codex", []);
    await t.read();
    expect(t.stateOf("codex")).toMatchObject({ attention: ["board"], quiet: [] });
  });

  it("stays quiet about a signed-out agent until its login is known to be fine, whatever else is silenced", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    const machines = t.board.services.fleet.list();
    let state: "logged-out" | "unknown" | "ok" = "ok";
    vi.spyOn(t.board.services.fleet, "list").mockImplementation(() =>
      machines.map((m) => ({ ...m, logins: [{ name: "codex" as const, state, detail: null }] })),
    );
    vi.spyOn(t.board.services.fleet, "get").mockImplementation((id) =>
      t.board.services.fleet.list().find((m) => m.id === id)!,
    );
    const login = (now: typeof state) => {
      state = now;
      t.access.forgetQuiet();
      return t.stateOf("codex");
    };
    const say = (trouble: ProviderAttention, quiet: boolean) =>
      t.access.setQuiet(t.machine.id, "codex", { trouble, quiet });
    say("board", true);
    expect(login("logged-out")).toMatchObject({ attention: ["login", "board"], quiet: ["board"] });
    say("login", true);
    // A check that ran out of time says nothing about the login.
    login("unknown");
    expect(login("logged-out").quiet).toEqual(["board", "login"]);
    // Signed in: the board, silenced before it, still is, and the next sign-out shows.
    expect(login("ok")).toMatchObject({ attention: ["board"], quiet: ["board"] });
    expect(login("logged-out").quiet).toEqual(["board"]);
    // Each is brought back by itself, and one that is over can't be silenced ahead of the next.
    login("ok");
    say("login", true);
    say("board", false);
    expect(login("logged-out")).toMatchObject({ attention: ["login", "board"], quiet: [] });
  });

  it("still reminds of a board that goes missing while a silenced sign-out lasts", async () => {
    const t = await pair();
    await wereOn(t, "codex");
    await t.access.connect(t.machine.id, "codex");
    await t.read();
    const machines = t.board.services.fleet.list();
    const logins = [{ name: "codex" as const, state: "logged-out" as const, detail: null }];
    vi.spyOn(t.board.services.fleet, "list").mockImplementation(() => machines.map((m) => ({ ...m, logins })));
    vi.spyOn(t.board.services.fleet, "get").mockImplementation(() => ({ ...machines[0]!, logins }));
    t.access.setQuiet(t.machine.id, "codex", { trouble: "login", quiet: true });
    expect(remindsOf(t.stateOf("codex"))).toBeNull();
    t.engine.write("codex", []);
    t.tick(1);
    await t.read();
    expect(t.stateOf("codex")).toMatchObject({ attention: ["login", "board"], quiet: ["login"] });
    expect(remindsOf(t.stateOf("codex"))).toBe("board");
    // Connect settles the board alone.
    await t.access.connect(t.machine.id, "codex");
    expect(t.stateOf("codex")).toMatchObject({ attention: ["login"], quiet: ["login"] });
  });

  it("says why T3 Code threads can't start on a machine, while T3 Code is on", async () => {
    const t = await pair(["codex"]);
    await wereOn(t, "codex", "t3-code");
    const t3 = vi.spyOn(t.board.integrations.fleet, "t3Of").mockReturnValue({ state: "connected", detail: null });
    const blocked = () => t.access.threadsBlocked(t.machine.id);
    expect(blocked()).toEqual({ why: "its agents aren't connected to the board", fix: "providers" });
    expect(t.access.list()[0]!.threadsBlocked).toEqual(blocked());
    t3.mockReturnValue({ state: "read-only", detail: null });
    expect(blocked()).toEqual({ why: expect.stringContaining("can only read"), fix: "t3" });
    t3.mockReturnValue(null);
    expect(blocked()).toBeNull();
    t3.mockReturnValue({ state: "connected", detail: null });
    t.on("codex");
    expect(blocked()).toBeNull();
    t.on("codex", "t3-code");
    await t.access.connect(t.machine.id, "codex");
    await t.read();
    expect(blocked()).toBeNull();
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
