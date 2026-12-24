import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BRAND, MACHINE_PROTOCOL_VERSION, type MachineDescriptor } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../config.ts";
import { addressKind } from "../../http/addresses.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { harnessHomesFrom } from "../../services/skillSync.ts";
import { withoutProcesses } from "../../test/harness.ts";
import { createFleetClient, readDescriptor } from "./fleetClient.ts";
import { FleetClientError, safeOrigins } from "../shared/addresses.ts";

// The board's client, which reaches a machine over the connection the machine opened (ADR 0027), and the address
// rules a machine follows before it sends its credential to a board.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-machine-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config(overrides: Partial<Config> = {}): Config {
  const homeDir = tempDir();
  return {
    role: "runner",
    port: 0,
    webPort: 5317,
    host: "127.0.0.1",
    bind: "loopback",
    homeDir,
    dbPath: join(homeDir, "data.sqlite"),
    token: null,
    webDist: null,
    t3Home: "/nonexistent",
    pollers: false,
    userHome: "/nonexistent",
    harnessHomes: harnessHomesFrom({}, "/nonexistent"),
    sessionDirs: {
      claudeDir: "/nonexistent/.claude",
      copilotDir: "/nonexistent/.copilot",
      antigravityDir: "/nonexistent/.gemini/antigravity-cli",
      antigravityAppDir: "/nonexistent/.gemini/antigravity",
      codexHome: "/nonexistent/.codex",
    },
    worktreesDir: join(homeDir, "worktrees"),
    attachmentsDir: join(homeDir, "attachments"),
    modelPricesPath: join(homeDir, "model-prices.json"),
    ...overrides,
  };
}

async function startRunner(overrides: Partial<Config> = {}): Promise<RunningServer> {
  const server = await startServer(config(overrides), withoutProcesses());
  cleanups.push(() => server.close());
  return server;
}

const reasonOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "no error";
  } catch (error) {
    if (error instanceof FleetClientError) return error.reason;
    throw error;
  }
};

const URL_OF_ENGINE = "connection://engine-device";

/** A runner's descriptor, as it answers one. */
const descriptorOf = (instanceId: string, protocolVersion = MACHINE_PROTOCOL_VERSION): MachineDescriptor => ({
  id: BRAND.id,
  role: "runner",
  name: "engine",
  instanceId,
  version: BRAND.version,
  protocolVersion,
  capabilities: [],
  paired: true,
  updatesWithApp: false,
});

/** A client whose machine answers over a stand-in connection, recording each request. */
function client(answer: { instanceId: string; protocolVersion?: number; status?: number }) {
  let now = new Date("2026-01-01T00:00:00Z");
  const sent: Array<{ device: string; path: string; method: string }> = [];
  const fleetClient = createFleetClient({
    now: () => now,
    connections: {
      request: (device, path, init) => {
        sent.push({ device, path, method: init.method ?? "GET" });
        if (path === "/machine/descriptor") {
          return Promise.resolve(Response.json(descriptorOf(answer.instanceId, answer.protocolVersion)));
        }
        return Promise.resolve(Response.json({}, { status: answer.status ?? 200 }));
      },
    },
  });
  return { client: fleetClient, sent, later: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

describe("the board's requests to a machine", () => {
  it("are sent over the machine's connection, and nothing but the descriptor goes to a machine that isn't the one expected", async () => {
    const engine = randomUUID();
    const answer = { instanceId: randomUUID() };
    const { client: fleet, sent } = client(answer);
    const target = { instanceId: engine, url: URL_OF_ENGINE };
    expect(await reasonOf(fleet.request(target, "/fleet/session"))).toBe("wrong-machine");
    expect(sent).toEqual([{ device: "engine-device", path: "/machine/descriptor", method: "GET" }]);
    answer.instanceId = engine;
    expect((await fleet.request(target, "/fleet/session?x=1")).status).toBe(200);
    expect(sent.at(-1)).toEqual({ device: "engine-device", path: "/fleet/session?x=1", method: "GET" });
  });

  it("ask again who is there once the last answer is stale", async () => {
    const engine = randomUUID();
    const answer = { instanceId: engine };
    const { client: fleet, sent, later } = client(answer);
    const target = { instanceId: engine, url: URL_OF_ENGINE };
    await fleet.request(target, "/fleet/session");
    await fleet.request(target, "/fleet/session");
    expect(sent.filter((r) => r.path === "/machine/descriptor")).toHaveLength(1);
    answer.instanceId = randomUUID();
    later(31_000);
    expect(await reasonOf(fleet.request(target, "/fleet/session"))).toBe("wrong-machine");
    expect(sent.at(-1)?.path).toBe("/machine/descriptor");
  });

  it("are blocked on a protocol mismatch, but for the update, and the descriptor stays readable", async () => {
    const engine = randomUUID();
    const { client: fleet, sent } = client({ instanceId: engine, protocolVersion: MACHINE_PROTOCOL_VERSION - 1 });
    const target = { instanceId: engine, url: URL_OF_ENGINE };
    expect(await reasonOf(fleet.request(target, "/fleet/session"))).toBe("protocol-mismatch");
    expect((await fleet.describe(URL_OF_ENGINE)).protocolVersion).toBe(MACHINE_PROTOCOL_VERSION - 1);
    expect((await fleet.request(target, "/machine/update", { method: "POST" }, { anyProtocol: true })).status).toBe(
      200,
    );
    expect(sent.map((r) => r.path)).toEqual([
      "/machine/descriptor",
      "/machine/descriptor",
      "/machine/descriptor",
      "/machine/update",
    ]);
  });

  it("go to machine API paths only, however the path is spelled", async () => {
    const engine = randomUUID();
    const { client: fleet, sent } = client({ instanceId: engine });
    const target = { instanceId: engine, url: URL_OF_ENGINE };
    for (const path of [
      "/api/board",
      "/fleet/../api/board",
      "/fleet/%2e%2e/api/board",
      "//evil.example/fleet/x",
      // The API's old place, but for the update a runner of any version takes there.
      "/machine/session",
      "/machine/update/../../api/board",
    ]) {
      await expect(fleet.request(target, path)).rejects.toThrow(/not a machine API path/);
    }
    expect(sent).toEqual([]);
  });

  it("end in revoked when the machine no longer works for this board", async () => {
    const engine = randomUUID();
    const { client: fleet } = client({ instanceId: engine, status: 401 });
    expect(await reasonOf(fleet.session({ instanceId: engine, url: URL_OF_ENGINE }))).toBe("revoked");
  });
});

describe("what answers", () => {
  it("is read as a runner only when it says it is one of ours", async () => {
    const instanceId = randomUUID();
    expect((await readDescriptor(Response.json(descriptorOf(instanceId)), "engine")).instanceId).toBe(instanceId);
    const board = { ...descriptorOf(instanceId), role: "board" };
    expect(await reasonOf(readDescriptor(Response.json(board), "engine"))).toBe("not-a-runner");
    expect(await reasonOf(readDescriptor(new Response("<html>hello</html>"), "engine"))).toBe("not-a-runner");
    expect(await reasonOf(readDescriptor(new Response(null, { status: 404 }), "engine"))).toBe("not-a-runner");
  });
});

describe("where a machine sends its credential", () => {
  it("uses plain http only to loopback or the tailnet, by address", async () => {
    const names: Record<string, string[]> = {
      "board.tail1234.ts.net": ["100.101.102.103"],
      "board.lan": ["192.168.1.20"],
      "mixed.example": ["100.101.102.103", "203.0.113.9"],
      localhost: ["127.0.0.1"],
    };
    const resolve = (host: string) => Promise.resolve(names[host] ?? []);
    const origins = (url: string) => safeOrigins(url, resolve);
    expect(await origins("http://127.0.0.1:4317")).toEqual(["http://127.0.0.1:4317"]);
    expect(await origins("http://[::1]:4317")).toEqual(["http://[::1]:4317"]);
    expect(await origins("http://100.101.102.103:4317")).toEqual(["http://100.101.102.103:4317"]);
    expect(await origins("http://board.tail1234.ts.net:4317/")).toEqual(["http://100.101.102.103:4317"]);
    expect(await origins("http://localhost:4317")).toEqual(["http://127.0.0.1:4317"]);
    expect(await origins("https://board.example.com")).toEqual(["https://board.example.com"]);
    // A tailnet name has an IPv6 address too, and may list it first; every server listens on IPv4.
    names["board.tail1234.ts.net"] = ["fd7a:115c:a1e0::1", "100.101.102.103"];
    expect(await origins("http://board.tail1234.ts.net:4317")).toEqual([
      "http://100.101.102.103:4317",
      "http://[fd7a:115c:a1e0::1]:4317",
    ]);
    // A LAN or the internet over plain http: refused.
    for (const url of [
      "http://192.168.1.20:4317",
      "http://10.0.0.5:4317",
      "http://203.0.113.9:4317",
      "http://board.lan:4317",
      "http://mixed.example:4317",
      "http://unknown.example:4317",
      "http://user:pw@127.0.0.1:4317",
      "ftp://127.0.0.1",
      "not a url",
    ]) {
      expect([url, await reasonOf(origins(url))]).toEqual([url, "insecure-address"]);
    }
  });
});

/** A private (not loopback) IPv4 address of this machine, if it has one: a way in that isn't loopback. */
function lanAddress(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && ["private", "tailnet"].includes(addressKind(entry.address))) {
        return entry.address;
      }
    }
  }
  return null;
}

/** GET with a Host header of our choosing, which `fetch` won't send. */
const getAs = (address: string, port: number, path: string, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    httpRequest({ host: address, port, path, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });

// Linux and macOS only, like runners: Windows may filter a connection to its own LAN address instead of refusing it.
describe.skipIf(process.platform === "win32")("a runner listening beyond loopback", { timeout: 30_000 }, () => {
  it("stays on loopback unless asked", async (ctx) => {
    const lan = lanAddress();
    if (!lan) return ctx.skip();
    const runner = await startRunner();
    await expect(getAs(lan, runner.port, "/machine/descriptor", `${lan}:${runner.port}`)).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });

  it("serves the machine API to another address, and nothing else, whatever Host is claimed", async (ctx) => {
    const lan = lanAddress();
    if (!lan) return ctx.skip();
    const runner = await startRunner({ bind: "private" });
    const { port } = runner;
    expect(await getAs(lan, port, "/machine/descriptor", `${lan}:${port}`)).toBe(200);
    expect(await getAs(lan, port, "/fleet/session", `${lan}:${port}`)).toBe(401);
    // Not loopback, so the board's routes are closed even to a request that says it is local.
    for (const path of ["/api/health", "/api/board", "/events", "/mcp"]) {
      expect([path, await getAs(lan, port, path, `127.0.0.1:${port}`)]).toEqual([path, 403]);
    }
    // From this machine everything works as before.
    expect(await getAs("127.0.0.1", port, "/api/health", `127.0.0.1:${port}`)).toBe(200);
  });
});
