import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMANDS_PATH, DEVICES_PATH, type AddDeviceResult, type CommandReply } from "@repo/contracts";
import { expect, vi } from "vitest";
import type { Config } from "../config.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { startServer, type RunningServer } from "../server.ts";
import { withoutProcesses } from "./harness.ts";
import { ownFetch } from "./ownFetch.ts";
import { LOCAL_SIGN_IN, serverConfig } from "./serverConfig.ts";

// A real Cortex and a real runner joined to it, for what a command line on a machine does (ADR 0061).

export const cleanups: Array<() => Promise<void> | void> = [];
/** Ends what a test started, the last first. */
export async function endMachines(): Promise<void> {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
}

export async function start(config: Partial<Config>, overrides: IntegrationOverrides = {}): Promise<RunningServer> {
  const homeDir = config.homeDir ?? mkdtempSync(join(tmpdir(), "commands-"));
  const server = await startServer(
    serverConfig({ ...config, homeDir }),
    withoutProcesses({
      log: { warn: () => {}, info: () => {} },
      runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } },
      ...overrides,
    }),
  );
  cleanups.push(async () => {
    await server.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  return server;
}

/** Sends as a command line does, to the runner here: no key, and nothing of a browser's. */
export async function cli(runner: RunningServer, path: string, json?: unknown, headers: Record<string, string> = {}) {
  const res = await ownFetch(`${runner.url}${path}`, {
    ...(json === undefined ? {} : { method: "POST", body: JSON.stringify(json) }),
    headers: { ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers },
  });
  return {
    status: res.status,
    body: (await res.json()) as CommandReply & { error?: { code: string; message: string } },
  };
}

/** A Cortex and a runner, which `link` connects. `own` posts as the owner's page does. */
export async function pair(overrides: IntegrationOverrides = {}) {
  const cortex = await start({ signIn: LOCAL_SIGN_IN }, overrides);
  const runner = await start({ role: "runner" });
  const own = (path: string, json: unknown) =>
    ownFetch(`${cortex.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: cortex.url },
      body: JSON.stringify(json),
    });
  const added = (await (await own(DEVICES_PATH, { kind: "runner", name: "engine" })).json()) as AddDeviceResult;
  const link = () =>
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: cortex.url,
      token: added.token,
      board: { instanceId: cortex.ctx.instanceId, name: "board" },
    });
  return { cortex, runner, own, link };
}

export const connected = (runner: RunningServer) =>
  vi.waitFor(async () => expect((await cli(runner, COMMANDS_PATH, { command: "status" })).status).toBe(200), {
    timeout: 10_000,
    interval: 25,
  });
