import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, FLEET_DESCRIPTOR_PATH, type Machine, type MachineDescriptor } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./config.ts";
import { dataFolderInUse, takeDataFolder } from "./dataFolder.ts";
import { createConnectionFile } from "./fleet/runner/connectionFile.ts";
import { boardAddress } from "./fleet/shared/addresses.ts";
import type { IntegrationOverrides } from "./integrations/deps.ts";
import { createLocalRunner } from "./localRunner.ts";
import { startServer, type RunningServer } from "./server.ts";
import type { JoinCodesService } from "./services/machines/joinCodes.ts";
import { withoutProcesses } from "./test/harness.ts";
import { localCortexConfig, serverConfig } from "./test/serverConfig.ts";
import { ownFetch } from "./test/ownFetch.ts";

// Real servers on real sockets: a Cortex on this computer, and this computer's runner inside it (ADR 0041).

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const overrides: IntegrationOverrides = withoutProcesses({
  log: quiet,
  runnerHost: { outward: { fileCheckMs: 50, retryDelay: (failures) => (failures > 100 ? 60_000 : 100) } },
});

const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function start(config: Config): Promise<RunningServer> {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = await startServer(config, overrides);
  cleanups.push(() => server.close());
  return server;
}

/** A Cortex with its runner, in data dirs the test keeps across restarts. */
function dirs() {
  return { cortex: tempDir("cortex"), runner: tempDir("runner") };
}
const startCortex = (homes: { cortex: string; runner: string }, options: { runner?: boolean } = {}) =>
  start(
    localCortexConfig(
      { homeDir: homes.cortex, dbPath: join(homes.cortex, "data.sqlite") },
      {
        runnerHome: homes.runner,
        ...options,
      },
    ),
  );

const machinesOf = (cortex: RunningServer): Machine[] => cortex.ctx.integrations.fleet.list().machines;
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });
const connected = (cortex: RunningServer) =>
  until(() => {
    const [machine] = machinesOf(cortex);
    expect(machine?.connection).toBe("connected");
    return machine!;
  });
const runnerDevices = (cortex: RunningServer) =>
  cortex.ctx.services.devices.list().filter((device) => device.kind === "runner");

describe("this computer's runner inside a Cortex", { timeout: 30_000 }, () => {
  it("starts with Cortex, joins it over loopback with a code, and is a machine of its Fleet", async () => {
    const homes = dirs();
    const cortex = await startCortex(homes);
    const machine = await connected(cortex);
    const runner = cortex.localRunner!.server()!;
    expect(machine.instanceId).toBe(runner.ctx.instanceId);
    expect(cortex.localRunner!.status()).toMatchObject({ state: "running", error: null });
    // A runner of its own, apart from Cortex's data, which keeps its credential as `connect` would.
    expect(runner.homeDir).toBe(homes.runner);
    expect(createConnectionFile(homes.runner).read()?.board.instanceId).toBe(cortex.ctx.instanceId);
    expect(runnerDevices(cortex)).toHaveLength(1);
    // A normal runner, with the folders the user chooses, that updates with the app it is part of.
    const descriptor = (await (await ownFetch(`${runner.url}${FLEET_DESCRIPTOR_PATH}`)).json()) as MachineDescriptor;
    expect(descriptor).toMatchObject({ role: "runner", updatesWithApp: true });
    expect(descriptor.capabilities).toContain("checkouts");
    // So it isn't taken for a board's own runner of an older version, which cloned its projects and used that board's
    // T3 Code: each project's folder there is the user's to choose, once it has said which it has.
    expect(machine.clonesProjects).toBe(false);
    expect(cortex.ctx.integrations.fleet.clonesProjects(machine.id)).toBe(false);
    await until(() =>
      expect(cortex.ctx.integrations.machineProjects.state(machine.id, randomUUID())).toBe("not-set-up"),
    );
    // Its agent apps are this computer's, never Cortex's empty ones.
    expect(runner.ctx.config.userHome).toBe("/nonexistent");
  });

  it("connects again after a restart with the credential it kept, rather than joining again", async () => {
    const homes = dirs();
    const first = await startCortex(homes);
    const { id } = await connected(first);
    const [device] = runnerDevices(first);
    await first.close();

    const again = await startCortex(homes);
    const machine = await connected(again);
    expect(machine.id).toBe(id);
    expect(runnerDevices(again).map((d) => d.id)).toEqual([device!.id]);
    // Each start listens on another port here: the kept credential follows Cortex to it.
    expect(again.url).not.toBe(first.url);
    expect(createConnectionFile(homes.runner).read()?.url).toBe(boardAddress(again.url));
  });

  it("joins again by itself when its credential was revoked", async () => {
    const homes = dirs();
    const first = await startCortex(homes);
    await connected(first);
    const [device] = runnerDevices(first);
    first.ctx.services.devices.revoke(device!.id);
    await first.close();

    const again = await startCortex(homes);
    await connected(again);
    const [fresh] = runnerDevices(again);
    expect(fresh!.id).not.toBe(device!.id);
    expect(createConnectionFile(homes.runner).read()?.token.startsWith(`${fresh!.id}.`)).toBe(true);
  });

  it("joins again by itself when Cortex's data started again at the same address", async () => {
    const homes = dirs();
    const first = await startCortex(homes);
    await connected(first);
    const port = Number(new URL(first.url).port);
    await first.close();
    // A Cortex with nothing of the first one's, on the port the runner knows.
    const fresh = tempDir("cortex");
    const again = await start(
      localCortexConfig({ homeDir: fresh, dbPath: join(fresh, "data.sqlite"), port }, { runnerHome: homes.runner }),
    );
    await connected(again);
    expect(createConnectionFile(homes.runner).read()?.board.instanceId).toBe(again.ctx.instanceId);
  });

  it("lets agents on this computer use Cortex's MCP over loopback, with no credential", async () => {
    const cortex = await startCortex(dirs(), { runner: false });
    const call = (method: string, params: object = {}) =>
      ownFetch(`${cortex.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const init = await call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.status).toBe(200);
    expect(await init.text()).toContain("serverInfo");
    const tools = await call("tools/list");
    expect(tools.status).toBe(200);
    expect(await tools.text()).toContain("add_to_backlog");
  });

  it("can be switched off, and then Cortex has no machine of its own", async () => {
    const cortex = await startCortex(dirs(), { runner: false });
    expect(cortex.localRunner).toBeNull();
    expect(machinesOf(cortex)).toEqual([]);
  });

  it("starts none for a runner that works for another server, and leaves its connection alone", async () => {
    const homes = dirs();
    const elsewhere = randomUUID();
    createConnectionFile(homes.runner).write({
      url: "https://board.example.com",
      token: "abc.def",
      board: { instanceId: elsewhere, name: "Elsewhere" },
    });
    const cortex = await startCortex(homes);
    await until(() => expect(cortex.localRunner!.status().state).toBe("failed"));
    expect(cortex.localRunner!.status().error).toMatch(/runs tasks for Elsewhere at https:\/\/board\.example\.com/);
    expect(cortex.localRunner!.server()).toBeNull();
    expect(runnerDevices(cortex)).toEqual([]);
    expect(createConnectionFile(homes.runner).read()?.board.instanceId).toBe(elsewhere);
    // Nor does it keep that runner from starting.
    expect(dataFolderInUse(homes.runner)).toBe(false);
  });

  it("changes nothing of the connection of a runner too busy to answer, whose folder it is", async () => {
    const homes = dirs();
    const first = await startCortex(homes);
    await connected(first);
    const [device] = runnerDevices(first);
    await first.close();
    const file = createConnectionFile(homes.runner);
    const connection = file.read()!;
    // As a runner in another process has it, with no answer to a health request.
    const letGo = takeDataFolder(homes.runner);
    cleanups.push(letGo);

    // Its credential works: only the address would be written again.
    const second = await startCortex(homes);
    await until(() => expect(second.localRunner!.status().state).toBe("failed"));
    expect(second.localRunner!.status().error).toContain(`another server is using ${homes.runner}`);
    expect(file.read()).toEqual(connection);
    // And revoked, as in a Cortex from before it joined: the file would be removed.
    second.ctx.services.devices.revoke(device!.id);
    await second.close();
    const third = await startCortex(homes);
    await until(() => expect(third.localRunner!.status().state).toBe("failed"));
    expect(file.read()).toEqual(connection);
    await third.close();

    letGo();
    await connected(await startCortex(homes));
  });

  it("starts none beside a runner that already runs in its data dir", async () => {
    const homes = dirs();
    const other = await start(serverConfig({ role: "runner", homeDir: homes.runner }));
    const cortex = await startCortex(homes);
    await until(() => expect(cortex.localRunner!.status().state).toBe("failed"));
    expect(cortex.localRunner!.status().error).toContain(`already runs at ${other.url}`);
    // A code can't join this computer's runner (joinCodes.take): only stopping that one gets Cortex its own.
    expect(cortex.localRunner!.status().error).toContain("Stop that one");
    expect(cortex.localRunner!.status().error).not.toContain(" connect ");
    expect(cortex.localRunner!.server()).toBeNull();
  });
});

it("leaves a runner's folder that a newer version used alone, in the desktop app", { timeout: 30_000 }, async () => {
  const homes = dirs();
  const config = localCortexConfig(
    { homeDir: homes.cortex, dbPath: join(homes.cortex, "data.sqlite"), startedBy: "desktop" },
    { runnerHome: homes.runner },
  );
  const first = await start(config);
  await connected(first);
  await first.close();
  const data = new DatabaseSync(join(homes.runner, "data.sqlite"));
  data.prepare("INSERT INTO migrations (name, applied_at) VALUES (?, ?)").run("9999_newer.sql", "2099-01-01");
  data.close();
  // Cortex itself goes on: its own data is this version's.
  const second = await start(config);
  await until(() => expect(second.localRunner!.status()).toMatchObject({ state: "failed" }));
  expect(second.localRunner!.status().error).toContain("newer version");
  expect(dataFolderInUse(homes.runner)).toBe(false);
});

describe("this computer's runner when joining Cortex fails", () => {
  it("stops listening, and joins again by itself after a wait", async () => {
    const homes = dirs();
    const cortex = localCortexConfig({ homeDir: homes.cortex, port: 4319 }, { runnerHome: homes.runner });
    let listening = 0;
    let tries = 0;
    const runner = createLocalRunner({
      cortex,
      runner: cortex.localRunner!,
      boardInstanceIds: () => [],
      verifiesHere: () => false,
      joinCodes: () => ({ create: () => ({ code: "ABCD-EFGH" }) }) as unknown as JoinCodesService,
      take: () => () => {},
      start: (config) => {
        listening += 1;
        return Promise.resolve({
          url: "http://127.0.0.1:4318",
          homeDir: config.homeDir,
          ctx: { instanceId: randomUUID(), services: { settings: { get: () => ({ machineName: "engine" }) } } },
          close: () => ((listening -= 1), Promise.resolve()),
        } as unknown as RunningServer);
      },
      joinBoard: () => {
        tries += 1;
        if (tries === 1) return Promise.reject(new Error("Cortex isn't answering yet"));
        return Promise.resolve({
          token: "a.b",
          board: { instanceId: randomUUID(), name: "Cortex" },
          name: "engine",
          protocolVersion: 1,
        });
      },
      joinRetryMs: () => 10,
      log: { info: () => {}, warn: () => {} },
    });
    cleanups.push(() => runner.close());
    await runner.start();
    expect(runner.status()).toMatchObject({ state: "failed", url: null });
    expect(runner.status().error).toContain("Cortex isn't answering yet");
    expect(listening).toBe(0);
    await until(() => expect(runner.status()).toMatchObject({ state: "running", error: null }));
    expect(listening).toBe(1);
    expect(tries).toBe(2);
  });
});

describe("where this computer's runner reaches Cortex", () => {
  const ORIGIN = "https://cortex.example.com";

  /** Starts a local runner against a Cortex with `signIn`, with the runner and the join faked, and says where it joined. */
  async function joinedAt(signIn: Config["signIn"]): Promise<{ joined: string; stored: string | undefined }> {
    const homes = dirs();
    const cortex = localCortexConfig({ homeDir: homes.cortex, port: 4319, signIn }, { runnerHome: homes.runner });
    let joined = "";
    const runner = createLocalRunner({
      cortex,
      runner: cortex.localRunner!,
      boardInstanceIds: () => [],
      verifiesHere: () => false,
      joinCodes: () => ({ create: () => ({ code: "ABCD-EFGH" }) }) as unknown as JoinCodesService,
      take: () => () => {},
      start: (config) =>
        Promise.resolve({
          url: "http://127.0.0.1:4318",
          homeDir: config.homeDir,
          ctx: { instanceId: randomUUID(), services: { settings: { get: () => ({ machineName: "engine" }) } } },
          close: () => Promise.resolve(),
        } as unknown as RunningServer),
      joinBoard: (url) => {
        joined = url;
        return Promise.resolve({
          token: "a.b",
          board: { instanceId: randomUUID(), name: "Cortex" },
          name: "engine",
          protocolVersion: 1,
        });
      },
      log: { info: () => {}, warn: () => {} },
    });
    await runner.start();
    expect(runner.status()).toMatchObject({ state: "running", error: null });
    return { joined, stored: createConnectionFile(homes.runner).read()?.url };
  }

  it("is this computer's loopback address with `local` sign-in", async () => {
    expect(await joinedAt(localCortexConfig().signIn)).toEqual({
      joined: "http://127.0.0.1:4319",
      stored: "http://127.0.0.1:4319",
    });
  });

  it("is Cortex's public address with another sign-in, whose guard answers only that one", async () => {
    const workos = {
      provider: { kind: "workos" as const, apiKey: "sk_test", clientId: "client_test" },
      ownerEmail: "owner@example.com",
      origin: ORIGIN,
      cookieSecret: "a cookie secret that only tests use",
    };
    expect(await joinedAt(workos)).toEqual({ joined: ORIGIN, stored: ORIGIN });
  });
});
