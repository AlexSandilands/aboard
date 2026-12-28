import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVER_MOVED_FILE, SERVICE_SWITCHES_FILE, ServiceMovedNotice, ServiceSwitches } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { dataFolderInUse } from "../dataFolder.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { startServer, type RunningServer } from "../server.ts";
import type { ServerMoveHooks } from "../serverMoves/index.ts";
import { git } from "../test/gitRepo.ts";
import { withoutProcesses } from "../test/harness.ts";
import { localCortexConfig, serverConfig } from "../test/serverConfig.ts";
import { asOwner } from "../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { createSupervisor, type SupervisorDeps } from "./supervisor.ts";
import { writeSwitches } from "./switches.ts";
import { ownFetch } from "../test/ownFetch.ts";

// The background service with its real servers: the runner, and this computer's Cortex with a runner inside it.

/**
 * For a server to start or stop: each start makes its databases on disk, with every migration, and Cortex starts a runner
 * too. A busy Windows runner has taken over 10 seconds for what takes it 2 otherwise (#349).
 */
const START_WAIT = { timeout: 30_000, interval: 50 } as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function config(overrides: Partial<Config> = {}): Config {
  const made = serverConfig(overrides);
  cleanups.push(() => rmSync(made.homeDir, { recursive: true, force: true }));
  return made;
}

function service(
  switches: Partial<ServiceSwitches> | null,
  overrides: Partial<SupervisorDeps> = {},
  configs: { runner?: Partial<Config> } = {},
) {
  const runner = config({ role: "runner", ...configs.runner });
  // This computer's Cortex, with the runner inside it on the service runner's data dir, as serviceConfigs makes it.
  const cortex = localCortexConfig({}, { runnerHome: runner.homeDir });
  cleanups.push(() => rmSync(cortex.homeDir, { recursive: true, force: true }));
  if (switches) writeSwitches(runner.homeDir, ServiceSwitches.parse(switches));
  const lines: string[] = [];
  const supervisor = createSupervisor({
    runner,
    cortex: () => cortex,
    start: (given, parts) =>
      startServer(
        given,
        withoutProcesses({ log: { info() {}, warn() {} }, runnerHost: { outward: { fileCheckMs: 20 } } }),
        parts,
      ),
    onRestart: () => {},
    checkMs: 20,
    retryMs: 50,
    log: { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) },
    ...overrides,
  });
  cleanups.push(() => supervisor.close());
  const set = (next: Partial<ServiceSwitches>) => writeSwitches(runner.homeDir, ServiceSwitches.parse(next));
  return { supervisor, runner, cortex, lines, set };
}

const healthOf = async (server: RunningServer | null) =>
  server ? (((await (await ownFetch(`${server.url}/api/health`)).json()) as { role: string }).role ?? null) : null;

describe("the background service", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("logs that a private runner listens on every interface, and records the address callers here use", async () => {
    const { supervisor, runner, lines } = service(null, {}, { runner: { bind: "private" } });
    await supervisor.start();
    const { url, port } = supervisor.runner()!;
    expect(lines.join("\n")).toContain(
      `is listening on every network interface, port ${port}, for private networks only`,
    );
    expect(url).toBe(`http://127.0.0.1:${port}`);
    expect(JSON.parse(readFileSync(join(runner.homeDir, "server.json"), "utf8"))).toMatchObject({ url });
  });

  it("runs the runner alone by default, and stops it when it is switched off", async () => {
    const { supervisor, set } = service(null);
    await supervisor.start();
    const runner = supervisor.runner();
    expect(await healthOf(runner)).toBe("runner");
    expect(supervisor.cortex()).toBeNull();

    set({ runner: false });
    await vi.waitFor(() => expect(supervisor.runner()).toBeNull(), START_WAIT);
    await expect(ownFetch(`${runner!.url}/api/health`)).rejects.toThrow("ECONNREFUSED");
  });

  it("runs this computer's Cortex in the runner's place, with the runner inside it, and the runner again after", async () => {
    const { supervisor, set, runner } = service(null);
    await supervisor.start();
    const alone = supervisor.runner()!;

    set({ runner: true, cortex: true });
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);
    expect(supervisor.runner()).toBeNull();
    await expect(ownFetch(`${alone.url}/api/health`)).rejects.toThrow("ECONNREFUSED");
    // The runner inside it is on the service runner's data dir, and Cortex joined it to itself.
    const inside = supervisor.cortex()!.localRunner!;
    await vi.waitFor(() => expect(inside.status().state).toBe("running"), START_WAIT);
    expect(inside.server()!.homeDir).toBe(runner.homeDir);
    expect(createConnectionFile(runner.homeDir).read()?.url).toContain(supervisor.cortex()!.url.replace(/\/$/, ""));

    set({ runner: true, cortex: false });
    await vi.waitFor(async () => expect(await healthOf(supervisor.runner())).toBe("runner"), START_WAIT);
    expect(supervisor.cortex()).toBeNull();
  });

  it("leaves the desktop app a notice of where the server went when a move stops its Cortex", async () => {
    let hooks: Partial<ServerMoveHooks> = {};
    const { supervisor, set, runner } = service(null, {
      start: async (given, parts) => {
        const started = await startServer(
          given,
          withoutProcesses({ log: { info() {}, warn() {} }, runnerHost: { outward: { fileCheckMs: 20 } } }),
          parts,
        );
        const own = started.onServerMove.bind(started);
        started.onServerMove = (moveHooks) => {
          hooks = moveHooks;
          own(moveHooks);
        };
        return started;
      },
    });
    await supervisor.start();
    set({ runner: true, cortex: true });
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);

    hooks.stopHere!("https://board.example.com");
    expect(
      ServiceMovedNotice.parse(JSON.parse(readFileSync(join(runner.homeDir, SERVER_MOVED_FILE), "utf8"))),
    ).toMatchObject({ url: "https://board.example.com" });
    await vi.waitFor(async () => expect(await healthOf(supervisor.runner())).toBe("runner"), START_WAIT);
    expect(supervisor.cortex()).toBeNull();
  });

  it("starts Cortex only once the service's runner has ended its runs", async () => {
    const { supervisor, set, lines } = service(null);
    await supervisor.start();
    const runnerHost = supervisor.runner()!.ctx.integrations.runnerHost;
    const runs = vi.spyOn(runnerHost, "machineWorkInFlight").mockReturnValue(1);
    set({ runner: true, cortex: true });
    await vi.waitFor(() => expect(lines.join("\n")).toContain("the local Cortex starts when the runs"), START_WAIT);
    expect(supervisor.cortex()).toBeNull();
    runs.mockReturnValue(0);
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);
  });

  it("waits while the app's own Cortex has its data, and takes over when it ends", async () => {
    const { supervisor, cortex, lines } = service({ cortex: true });
    const app = await startServer(cortex, withoutProcesses());
    cleanups.push(() => app.close());
    await supervisor.start();
    expect(supervisor.cortex()).toBeNull();
    expect(lines.filter((line) => line.includes(`another one is running on its data dir, at ${app.url}`))).toHaveLength(
      1,
    );
    await app.close();
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);
  });

  // Keep this computer connected when the app is closed (ADR 0058): on, off and on again.
  it("goes back and forth between the app and the service as the same machine", async () => {
    const { supervisor, cortex, set } = service({ runner: false });
    await supervisor.start();
    const machineOf = async (server: RunningServer) => {
      await vi.waitFor(
        () => expect(server.ctx.integrations.fleet.list().machines.map((m) => m.connection)).toEqual(["connected"]),
        START_WAIT,
      );
      const [machine] = server.ctx.integrations.fleet.list().machines;
      return machine!;
    };
    const startApp = async () => {
      const app = await startServer(
        cortex,
        withoutProcesses({ log: { info() {}, warn() {} }, runnerHost: { outward: { fileCheckMs: 20 } } }),
      );
      cleanups.push(() => app.close());
      return app;
    };

    let app = await startApp();
    const { id, instanceId } = await machineOf(app);
    const { projects, tasks, fleet } = app.ctx.services;
    asOwner(() => fleet.update(id, { name: "Workbench" }));
    const folder = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-folder-`)));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    git(folder, "init", "--quiet");
    git(folder, "remote", "add", "origin", "git@github.com:acme/shop.git");
    const project = projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    await app.ctx.integrations.machineProjects.set(id, project.id, folder);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => tasks.create({ projectId: project.id, title: "Fix the basket", plan }));
    await app.ctx.integrations.fleetSync.handOver(task.id, id, "user");

    const isTheSame = async (server: RunningServer) => {
      expect(await machineOf(server)).toMatchObject({ id, instanceId, name: "Workbench" });
      const { integrations, services } = server.ctx;
      expect(services.devices.list().filter((device) => device.kind === "runner")).toHaveLength(1);
      expect(services.holds.get(task.id)?.machineId).toBe(id);
      await vi.waitFor(
        async () => expect(await integrations.machineProjects.view(id)).toMatchObject({ projects: [{ path: folder }] }),
        START_WAIT,
      );
    };
    for (let round = 0; round < 2; round++) {
      await app.close();
      set({ runner: true, cortex: true });
      await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);
      await isTheSame(supervisor.cortex()!);
      set({ runner: false, cortex: false, now: ["runner", "cortex"] });
      await vi.waitFor(() => expect(dataFolderInUse(cortex.homeDir)).toBe(false), START_WAIT);
      app = await startApp();
      await isTheSame(app);
    }
  });

  it("lets a part's runs end before it stops it, unless told to stop now", async () => {
    const { supervisor, set, lines } = service(null);
    await supervisor.start();
    const { runnerHost } = supervisor.runner()!.ctx.integrations;
    const runs = vi.spyOn(runnerHost, "workInFlight").mockReturnValue(1);
    set({ runner: false });
    await vi.waitFor(() => expect(lines.at(-1)).toContain("stops when its runs have ended"), START_WAIT);
    expect(await healthOf(supervisor.runner())).toBe("runner");
    // Ending the local Cortex's is not ending the runner's.
    set({ runner: false, cortex: false, now: ["cortex"] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await healthOf(supervisor.runner())).toBe("runner");
    set({ runner: false, now: ["runner"] });
    await vi.waitFor(() => expect(supervisor.runner()).toBeNull(), START_WAIT);
    runs.mockRestore();
  });

  it("doesn't start the local Cortex on data a newer version has used", async () => {
    const { supervisor, cortex, lines } = service({ cortex: true });
    const app = await startServer(cortex, withoutProcesses());
    await app.close();
    const version = (set?: number) => {
      const db = new DatabaseSync(join(cortex.homeDir, SERVER_DB_FILE));
      try {
        if (set !== undefined) db.exec(`PRAGMA user_version = ${set}`);
        return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      } finally {
        db.close();
      }
    };
    const current = version();
    version(current + 1);
    await supervisor.start();
    expect(supervisor.cortex()).toBeNull();
    expect(lines.filter((line) => line.includes("used by a newer version"))).toHaveLength(1);

    version(current);
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);
  });

  it("goes on as it was when the switches can't be read", async () => {
    const { supervisor, runner, lines } = service({ cortex: true });
    await supervisor.start();
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), START_WAIT);
    mkdirSync(runner.homeDir, { recursive: true });
    writeFileSync(join(runner.homeDir, SERVICE_SWITCHES_FILE), "{ nonsense");
    await vi.waitFor(() => expect(lines.at(-1)).toContain("the switches can't be read"), START_WAIT);
    expect(await healthOf(supervisor.cortex())).toBe("cortex");
    expect(supervisor.runner()).toBeNull();
  });
});
