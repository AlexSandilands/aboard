import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAND, SERVICE_SWITCHES_FILE, ServiceSwitches, type HostedRunnerStatus } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { createConnectionFile } from "../integrations/fleet/connectionFile.ts";
import { startServer, type RunningServer } from "../server.ts";
import { withoutProcesses } from "../test/harness.ts";
import { serverConfig } from "../test/serverConfig.ts";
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

function service(switches: Partial<ServiceSwitches> | null, overrides: Partial<SupervisorDeps> = {}) {
  const runner = config({ role: "runner" });
  const server = config();
  if (switches) writeSwitches(runner.homeDir, ServiceSwitches.parse(switches));
  const lines: string[] = [];
  const supervisor = createSupervisor({
    runner,
    server: () => server,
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

  it("gives the local server its runner, which that server can't switch or double", async () => {
    const { supervisor, set } = service({ server: true });
    await supervisor.start();
    const board = supervisor.server()!;
    const status = await hosted(board);
    expect(status).toMatchObject({ service: true, state: "running", url: supervisor.runner()!.url, board: null });

    const refused = await fetch(`${board.url}/api/runner`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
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
    set({ runner: false, now: true });
    await vi.waitFor(() => expect(supervisor.runner()).toBeNull(), 10_000);
    runs.mockRestore();
  });

  it("tells the runner of the local server, whose runs an update waits for too", async () => {
    const { supervisor } = service({ server: true });
    await supervisor.start();
    const board = supervisor.server()!.ctx;
    const { runnerHost } = supervisor.runner()!.ctx.integrations;
    expect(runnerHost.localBoard()).toMatchObject({ instanceId: board.instanceId });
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
