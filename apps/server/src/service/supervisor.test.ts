import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BRAND,
  SERVER_MOVED_FILE,
  SERVICE_SWITCHES_FILE,
  ServiceMovedNotice,
  ServiceSwitches,
  type HostedRunnerStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { createConnectionFile } from "../integrations/fleet/connectionFile.ts";
import { startServer, type RunningServer } from "../server.ts";
import type { ServerMoveHooks } from "../serverMoves/index.ts";
import { withoutProcesses } from "../test/harness.ts";
import { localCortexConfig, serverConfig } from "../test/serverConfig.ts";
import { createSupervisor, type SupervisorDeps } from "./supervisor.ts";
import { writeSwitches } from "./switches.ts";

// The background service with its two real servers, on data dirs of their own.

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
  configs: { runner?: Partial<Config>; server?: Partial<Config> } = {},
) {
  const runner = config({ role: "runner", ...configs.runner });
  const server = config(configs.server);
  // This computer's Cortex, with the runner inside it on the service runner's data dir, as serviceConfigs makes it.
  const cortex = localCortexConfig({}, { runnerHome: runner.homeDir });
  cleanups.push(() => rmSync(cortex.homeDir, { recursive: true, force: true }));
  if (switches) writeSwitches(runner.homeDir, ServiceSwitches.parse(switches));
  const lines: string[] = [];
  const supervisor = createSupervisor({
    runner,
    server: () => server,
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
  return { supervisor, runner, server, lines, set };
}

const healthOf = async (server: RunningServer | null) =>
  server ? (((await (await fetch(`${server.url}/api/health`)).json()) as { role: string }).role ?? null) : null;

/** A port nothing listens on, held until `free` is called. */
async function takenPort(): Promise<{ port: number; free: () => Promise<void> }> {
  const holder = createServer();
  await new Promise<void>((resolve) => void holder.listen(0, "127.0.0.1", resolve));
  const free = () => new Promise<void>((resolve) => void holder.close(() => resolve()));
  cleanups.push(free);
  return { port: (holder.address() as AddressInfo).port, free };
}

const letOthersRunHere = (board: RunningServer) =>
  fetch(`${board.url}/api/runner`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });

const hosted = async (board: RunningServer | null): Promise<HostedRunnerStatus> =>
  (await (await fetch(`${board!.url}/api/runner`)).json()) as HostedRunnerStatus;

describe("the background service", { timeout: 30_000 }, () => {
  it("runs the runner alone until the local server is switched on, and switches each while it runs", async () => {
    const { supervisor, set } = service(null);
    await supervisor.start();
    expect(await healthOf(supervisor.runner())).toBe("runner");
    expect(supervisor.server()).toBeNull();

    set({ server: true });
    await vi.waitFor(async () => expect(await healthOf(supervisor.server())).toBe("board"), 10_000);
    const runner = supervisor.runner();

    set({ runner: false, server: true });
    await vi.waitFor(() => expect(supervisor.runner()).toBeNull(), 10_000);
    await expect(fetch(`${runner!.url}/api/health`)).rejects.toThrow("fetch failed");
    expect(await healthOf(supervisor.server())).toBe("board");
  });

  it("runs this computer's Cortex in the runner's place, with the runner inside it, and the runner again after", async () => {
    const { supervisor, set, runner } = service(null);
    await supervisor.start();
    const alone = supervisor.runner()!;

    set({ runner: true, cortex: true });
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), 10_000);
    expect(supervisor.runner()).toBeNull();
    await expect(fetch(`${alone.url}/api/health`)).rejects.toThrow("fetch failed");
    // The runner inside it is on the service runner's data dir, and Cortex joined it to itself.
    const inside = supervisor.cortex()!.localRunner!;
    await vi.waitFor(() => expect(inside.status().state).toBe("running"), 10_000);
    expect(inside.server()!.homeDir).toBe(runner.homeDir);
    expect(createConnectionFile(runner.homeDir).read()?.url).toContain(supervisor.cortex()!.url.replace(/\/$/, ""));

    set({ runner: true, cortex: false });
    await vi.waitFor(async () => expect(await healthOf(supervisor.runner())).toBe("runner"), 10_000);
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
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), 10_000);

    hooks.stopHere!("https://board.example.com");
    expect(
      ServiceMovedNotice.parse(JSON.parse(readFileSync(join(runner.homeDir, SERVER_MOVED_FILE), "utf8"))),
    ).toMatchObject({ url: "https://board.example.com" });
    await vi.waitFor(async () => expect(await healthOf(supervisor.runner())).toBe("runner"), 10_000);
    expect(supervisor.cortex()).toBeNull();
  });

  it("starts Cortex only once the service's runner has ended its runs", async () => {
    const { supervisor, set, lines } = service(null);
    await supervisor.start();
    const runnerHost = supervisor.runner()!.ctx.integrations.runnerHost;
    const runs = vi.spyOn(runnerHost, "machineWorkInFlight").mockReturnValue(1);
    set({ runner: true, cortex: true });
    await vi.waitFor(() => expect(lines.join("\n")).toContain("the local Cortex starts when the runs"), 10_000);
    expect(supervisor.cortex()).toBeNull();
    runs.mockReturnValue(0);
    await vi.waitFor(async () => expect(await healthOf(supervisor.cortex())).toBe("cortex"), 10_000);
  });

  it("gives the local server its runner, which that server can't switch or double", async () => {
    const { supervisor, set } = service({ server: true });
    await supervisor.start();
    const board = supervisor.server()!;
    const status = await hosted(board);
    expect(status).toMatchObject({ service: true, state: "running", url: supervisor.runner()!.url, board: null });

    const refused = await letOthersRunHere(board);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("service runner off");

    set({ runner: false, server: true });
    await vi.waitFor(async () => expect(await hosted(board)).toMatchObject({ service: false, state: "off" }), 10_000);
  });

  it("won't have the runner work for the board beside it", async () => {
    const { supervisor, runner } = service({ server: true });
    await supervisor.start();
    const board = supervisor.server()!;
    const made = await fetch(`${board.url}/api/devices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "runner", name: "Here" }),
    });
    const { token } = (await made.json()) as { token: string };
    createConnectionFile(runner.homeDir).write({
      url: board.url,
      token,
      board: { instanceId: board.ctx.instanceId, name: "Here" },
    });
    await vi.waitFor(
      async () => expect((await hosted(board)).notConnected).toContain("its tasks already run here"),
      10_000,
    );

    // Disconnecting it from that board's page forgets the credential at once.
    const after = await fetch(`${board.url}/api/runner/pairing`, { method: "DELETE" });
    expect(await after.json()).toMatchObject({ board: null, notConnected: null });
    expect(createConnectionFile(runner.homeDir).read()).toBeNull();
  });

  it("keeps the runner going while the app's own server has the board's data, and takes over when it ends", async () => {
    const { supervisor, server, lines } = service({ server: true });
    const app = await startServer(server, withoutProcesses());
    cleanups.push(() => app.close());
    await supervisor.start();
    expect(await healthOf(supervisor.runner())).toBe("runner");
    expect(supervisor.server()).toBeNull();
    expect(lines.filter((line) => line.includes(`another one is running on its data dir, at ${app.url}`))).toHaveLength(
      1,
    );
    await app.close();
    await vi.waitFor(async () => expect(await healthOf(supervisor.server())).toBe("board"), 10_000);
  });

  it("lets a part's runs end before it stops it, unless told to stop now", async () => {
    const { supervisor, set, lines } = service(null);
    await supervisor.start();
    const { runnerHost } = supervisor.runner()!.ctx.integrations;
    const runs = vi.spyOn(runnerHost, "workInFlight").mockReturnValue(1);
    set({ runner: false });
    await vi.waitFor(() => expect(lines.at(-1)).toContain("stops when its runs have ended"), 10_000);
    expect(await healthOf(supervisor.runner())).toBe("runner");
    // Ending the local server's is not ending the runner's.
    set({ runner: false, server: false, now: ["server"] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await healthOf(supervisor.runner())).toBe("runner");
    set({ runner: false, now: ["runner"] });
    await vi.waitFor(() => expect(supervisor.runner()).toBeNull(), 10_000);
    runs.mockRestore();
  });

  it("takes over from a runner the local server hosts on the same port, once that one's runs have ended", async () => {
    const { port, free } = await takenPort();
    await free();
    const { supervisor, set, lines } = service(
      { runner: false, server: true },
      {},
      { runner: { port }, server: { hostedRunnerPort: port } },
    );
    await supervisor.start();
    const board = supervisor.server()!;
    await letOthersRunHere(board);
    const own = await hosted(board);
    expect(own).toMatchObject({ service: false, state: "running", port });

    const hostedRunner = board.ctx.hostedRunner!;
    const runs = vi.spyOn(hostedRunner, "own").mockReturnValue({ running: true, runs: 1 });
    set({ runner: true, server: true });
    await vi.waitFor(
      () => expect(lines.at(-1)).toContain("when the runs of the runner the local server hosts"),
      10_000,
    );
    expect((await hosted(board)).instanceId).toBe(own.instanceId);
    runs.mockRestore();

    await vi.waitFor(() => expect(supervisor.runner()).not.toBeNull(), 10_000);
    const status = await hosted(board);
    expect(status).toMatchObject({ service: true, state: "running", port });
    expect(status.instanceId).toBe(supervisor.runner()!.ctx.instanceId);

    // The setting is still on, so the board hosts its own again when the service's is switched off.
    set({ runner: false, server: true });
    await vi.waitFor(async () => {
      expect(await hosted(board)).toMatchObject({ service: false, state: "running", instanceId: own.instanceId });
    }, 10_000);
  });

  it("leaves the port to its own runner while that can't start, and says why", async () => {
    const { port, free } = await takenPort();
    const { supervisor } = service({ server: true }, {}, { runner: { port }, server: { hostedRunnerPort: port } });
    await supervisor.start();
    const board = supervisor.server()!;
    board.ctx.services.settings.setHostedRunner({ enabled: true, bind: "loopback" });
    await board.ctx.hostedRunner!.start();
    const status = await hosted(board);
    expect(status).toMatchObject({ service: true, state: "failed" });
    expect(status.error).toMatch(/^The runner can't start yet: .*EADDRINUSE/);
    expect((await letOthersRunHere(board)).status).toBe(409);
    expect(board.ctx.hostedRunner!.own().running).toBe(false);

    await free();
    await vi.waitFor(async () => expect(await hosted(board)).toMatchObject({ state: "running", error: null }), 10_000);
    expect(await healthOf(supervisor.runner())).toBe("runner");
  });

  it("waits for the runs of a runner the local server hosts before it stops that server", async () => {
    const { supervisor, set, lines } = service(
      { runner: false, server: true },
      {},
      { server: { hostedRunnerPort: 0 } },
    );
    await supervisor.start();
    const hostedRunner = supervisor.server()!.ctx.hostedRunner!;
    const runs = vi.spyOn(hostedRunner, "own").mockReturnValue({ running: true, runs: 1 });
    set({ runner: false, server: false });
    await vi.waitFor(() => expect(lines.at(-1)).toContain("stops when its runs have ended"), 10_000);
    expect(await healthOf(supervisor.server())).toBe("board");
    runs.mockRestore();
    await vi.waitFor(() => expect(supervisor.server()).toBeNull(), 10_000);
  });

  it("doesn't start the local server on data a newer version has used", async () => {
    const { supervisor, server, lines } = service({ server: true });
    const app = await startServer(server, withoutProcesses());
    await app.close();
    const change = (sql: string) => {
      const db = new DatabaseSync(server.dbPath);
      db.exec(sql);
      db.close();
    };
    change("INSERT INTO migrations (name, applied_at) VALUES ('9999_from_the_future.sql', '2030-01-01')");
    await supervisor.start();
    expect(await healthOf(supervisor.runner())).toBe("runner");
    expect(supervisor.server()).toBeNull();
    expect(lines.filter((line) => line.includes("used by a newer version"))).toHaveLength(1);

    change("DELETE FROM migrations WHERE name = '9999_from_the_future.sql'");
    await vi.waitFor(async () => expect(await healthOf(supervisor.server())).toBe("board"), 10_000);
  });

  it("tells the runner of the local server, whose runs an update waits for too", async () => {
    const { supervisor } = service({ server: true });
    await supervisor.start();
    const board = supervisor.server()!.ctx;
    const { runnerHost } = supervisor.runner()!.ctx.integrations;
    expect(runnerHost.localBoard()).toMatchObject({ instanceIds: [board.instanceId] });
    expect(runnerHost.localBoard()!.workInFlight()).toBe(0);
  });

  it("goes on as it was when the switches can't be read", async () => {
    const { supervisor, runner, lines } = service({ server: true });
    await supervisor.start();
    mkdirSync(runner.homeDir, { recursive: true });
    writeFileSync(join(runner.homeDir, SERVICE_SWITCHES_FILE), "{ nonsense");
    await vi.waitFor(() => expect(lines.at(-1)).toContain("the switches can't be read"), 10_000);
    expect(await healthOf(supervisor.server())).toBe("board");
    expect(await healthOf(supervisor.runner())).toBe("runner");
  });
});

describe("a board that could host a runner", { timeout: 30_000 }, () => {
  it("doesn't while this machine has one of its own", async () => {
    const runnerConfig = config({ role: "runner" });
    const runner = await startServer(runnerConfig, withoutProcesses());
    cleanups.push(() => runner.close());
    const board = await startServer(
      config({ otherRunnerHome: runnerConfig.homeDir, hostedRunnerPort: 0 }),
      withoutProcesses(),
    );
    cleanups.push(() => board.close());
    const status = (await (
      await fetch(`${board.url}/api/runner`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      })
    ).json()) as HostedRunnerStatus;
    expect(status.state).toBe("failed");
    expect(status.error).toContain(`already has a runner, at ${runner.url}`);
    expect(status.error).toContain(`${BRAND.id}-server service uninstall`);
  });
});
