import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RUN_HERE,
  BRAND,
  CONNECTION_PATH,
  DEVICES_PATH,
  FLEET_CONNECT_PATH,
  FLEET_DESCRIPTOR_PATH,
  FLEET_SESSION_PATH,
  FLEET_STATUS_PATH,
  FLEET_TASKS_PATH,
  FleetConnectInfo,
  MACHINE_PROTOCOL_VERSION,
  MachineFrame,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  resolveOperationModel,
  type AddDeviceResult,
  type BoardFrame,
  type Machine,
  type OutwardStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { Config } from "../../config.ts";
import { credentialWorks, runConnectCommand } from "../../cli/connect.ts";
import { openDatabase } from "../../db/database.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { STAND_IN_OWNER } from "../../signInConfig.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { defaultRunGit } from "../../integrations/backup/backup.ts";
import { withoutProcesses } from "../../test/harness.ts";
import { serverConfig, TEST_SIGN_IN } from "../../test/serverConfig.ts";
import { asRequester } from "../../services/requester.ts";
import { asOwner } from "../../test/signIn.ts";
import type { Runner } from "../../sail/types.ts";
import type { IntegrationOverrides } from "../../integrations/deps.ts";
import { createConnectionFile } from "./connectionFile.ts";
import { createOutward } from "./outward.ts";
import { bytesOf, decodeFrame, encodeFrame, keepAlive } from "../shared/socket.ts";
import { ownerBrowserAt } from "../../test/moves.ts";
import { removeFolder } from "../../test/removeFolder.ts";
import { leaveUnplaced } from "../../test/unplaced.ts";
import { ownFetch } from "../../test/ownFetch.ts";

// Real servers on real sockets: a machine that connects to its board by itself (ADR 0027).

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };

async function start(config: Partial<Config>, overrides: IntegrationOverrides = {}): Promise<RunningServer> {
  const full = serverConfig(config);
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      // Sail's pass after a change, and the next try at a machine that didn't answer, come at once rather than after
      // 1s and 2s: most of what this file waits for.
      sailDebounceMs: 20,
      fleet: { retryMs: 50 },
      runnerHost: {
        outward: {
          fileCheckMs: 50,
          retryDelay: (failures) => (failures > 100 ? 60_000 : 100),
        },
      },
      ...overrides,
    }),
  );
  cleanups.push(async () => {
    await server.close();
    if (!config.homeDir) await removeFolder(full.homeDir);
  });
  return server;
}

/** A runner's outward connection as the tests have it, with `timing` on top. */
const outwardEvery = (timing: { heartbeatEveryMs: number }): IntegrationOverrides => ({
  runnerHost: {
    outward: { fileCheckMs: 50, retryDelay: () => 100, ...timing },
  },
});

const startCortex = (overrides: IntegrationOverrides = {}, config: Partial<Config> = {}) =>
  start(
    {
      ...config,
      role: "cortex",
      signIn: {
        provider: { kind: "stand-in" },
        ownerEmail: STAND_IN_OWNER,
        origin: null,
        cookieSecret: "a cookie secret that only tests use",
      },
    },
    overrides,
  );

/** The owner's browser on `board`, signed in with the stand-in once and kept: it sends its cookie with each request. */
const browsers = new WeakMap<RunningServer, (path: string, init?: RequestInit) => Promise<Response>>();
async function ownerBrowser(board: RunningServer) {
  const known = browsers.get(board);
  if (known) return known;
  const { request } = await ownerBrowserAt(board.url);
  browsers.set(board, request);
  return request;
}

/** A credential for a machine, made as the owner makes one on the board's page. */
async function credential(board: RunningServer, name = "engine"): Promise<AddDeviceResult> {
  const res = await (
    await ownerBrowser(board)
  )(DEVICES_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "runner", name }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as AddDeviceResult;
}

/** What `connect` leaves for the runner to find. */
const connectTo = (runner: RunningServer, board: RunningServer, token: string, url = board.url) =>
  createConnectionFile(homeOf(runner)).write({
    url,
    token,
    board: { instanceId: board.ctx.instanceId, name: "board" },
  });

const homeOf = (server: RunningServer) => (server.ctx.config as Config).homeDir;
const statusOf = async (runner: RunningServer) =>
  (await (await ownFetch(`${runner.url}${CONNECTION_PATH}`)).json()) as OutwardStatus;
const machinesOf = (board: RunningServer): Machine[] => board.ctx.integrations.fleet.list().machines;
const connected = (board: RunningServer) =>
  vi.waitFor(
    () => {
      const [machine] = machinesOf(board);
      expect(machine?.connection).toBe("connected");
      return machine!;
    },
    { timeout: 10_000, interval: 25 },
  );
const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });

describe("a machine that connects by itself", { timeout: 30_000 }, () => {
  it("joins the board with its credential, and the board's calls reach it over that connection", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const { token, device } = await credential(board);
    connectTo(runner, board, token);

    const machine = await connected(board);
    expect(machine).toMatchObject({
      name: "engine",
      instanceId: runner.ctx.instanceId,
      routes: [{ kind: "socket", deviceId: device.id }],
      activeRoute: 0,
    });
    // Known from the first status, which the board reads once it is connected.
    await until(() => expect(machinesOf(board)[0]?.platform).toEqual(expect.any(String)));
    const status = await statusOf(runner);
    expect(status).toMatchObject({
      state: "connected",
      credential: device.id,
      error: null,
    });
    expect(status.board?.instanceId).toBe(board.ctx.instanceId);
    expect(JSON.stringify(status)).not.toContain(token);

    // A call with a body and a path that takes a query, through the machine's own routes.
    const { fleet } = board.ctx.integrations;
    const session = await fleet.request(machine.id, FLEET_SESSION_PATH);
    expect(await session.json()).toMatchObject({
      board: { instanceId: board.ctx.instanceId },
    });
    const refused = await fleet.request(machine.id, `${FLEET_TASKS_PATH}/t-1/stop`, { method: "POST", body: "{}" });
    expect(refused.status).toBe(400);
  });

  it("says every so often that it is online and ready, once the board let it in", async () => {
    const runner = await start({ role: "runner" }, outwardEvery({ heartbeatEveryMs: 40 }));
    const board = await fakeBoard();
    createConnectionFile(homeOf(runner)).write({
      url: board.url,
      token: "id.secret",
      board: board.identity,
    });
    const machine = await board.connection();
    await machine.ask(FLEET_DESCRIPTOR_PATH);
    expect(machine.heartbeats).toEqual([]);

    machine.send({
      type: "welcome",
      board: board.identity,
      protocolVersion: MACHINE_PROTOCOL_VERSION,
    });
    await until(() => expect(machine.heartbeats.length).toBeGreaterThan(2));
    // With how busy the machine is, for a board's pick on Any machine (ADR 0039).
    expect(machine.heartbeats[0]).toEqual({
      type: "heartbeat",
      status: "ready",
      load: {
        cpuBusy: expect.any(Number),
        cpus: expect.any(Number),
        memoryFree: expect.any(Number),
        memoryTotal: expect.any(Number),
        freeSlots: expect.any(Number),
        byBoard: { "": expect.any(Number) },
      },
    });
  });

  // A folder it can't write in stands in for a file Windows couldn't make private: either way the save throws (R2).
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "stays connected when it can't save what the welcome changed, and keeps it in memory (R2)",
    async () => {
      const runner = await start({ role: "runner" }, outwardEvery({ heartbeatEveryMs: 40 }));
      const board = await fakeBoard();
      const home = homeOf(runner);
      createConnectionFile(home).write({ url: board.url, token: "id.secret", board: board.identity });
      const machine = await board.connection();
      await machine.ask(FLEET_DESCRIPTOR_PATH);
      chmodSync(home, 0o500);
      cleanups.push(() => chmodSync(home, 0o700));

      // Renamed, and a Cortex that asks: both are saved to the file, which fails here.
      machine.send({
        type: "welcome",
        board: { ...board.identity, name: "renamed" },
        protocolVersion: MACHINE_PROTOCOL_VERSION,
        asks: true,
      });
      await until(() => expect(machine.heartbeats.length).toBeGreaterThan(2));
      expect(await statusOf(runner)).toMatchObject({ state: "connected", board: { name: "renamed" } });
      expect(createConnectionFile(home).read()?.board.name).toBe("fake");
    },
  );

  it("is heard from by its heartbeat, and gone once Cortex hears nothing for a while", async () => {
    // Looked at often, and given up on soon; the clock is the real one.
    const contact = { disconnectAfterMs: 400, lookEveryMs: 25 };
    const board = await startCortex({ fleet: { contact } });
    const runner = await start({ role: "runner" }, outwardEvery({ heartbeatEveryMs: 50 }));
    const { token } = board.ctx.services.devices.add({
      kind: "runner",
      name: "engine",
    });
    connectTo(runner, board, token);
    const machine = await connected(board);
    const stored = () => board.ctx.services.fleet.get(machine.id);
    const { tasks, projects } = board.ctx.services;
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const { id: projectId } = projects.create({ title: "Notes" });
    const task = asOwner(() => tasks.create({ projectId, title: "Held", sail: true, plan }));
    await board.ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");

    // Only the heartbeat moves this between two checks of the link, which are half a minute apart.
    const { lastSeenAt } = stored();
    await until(() => expect(stored().lastSeenAt! > lastSeenAt!).toBe(true));
    // With its reading, timed by the board's clock.
    expect(board.ctx.integrations.fleet.reading(machine.id)).toMatchObject({
      reading: { cpus: expect.any(Number), freeSlots: expect.any(Number) },
      ageMs: expect.any(Number),
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(stored().disconnectedAt).toBeNull();

    await runner.close();
    await until(() => expect(stored().disconnectedAt).toEqual(expect.any(String)));
    expect(tasks.summary(task.id)).toMatchObject({
      sail: false,
      attention: [{ kind: "machine_disconnected", message: "engine is disconnected" }],
    });
  });

  it("doesn't count as disconnected when its board was the one away", async () => {
    const config = serverConfig();
    cleanups.push(() => removeFolder(config.homeDir));
    const first = await startServer(config, withoutProcesses({ log: quiet }));
    const machine = first.ctx.services.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: [{ kind: "socket", deviceId: "gone" }],
    });
    // Last heard from long before the board went away.
    await first.close();
    const db = openDatabase(config.dbPath);
    db.exec("UPDATE fleet SET last_seen_at = '2020-01-01T00:00:00.000Z', created_at = '2020-01-01T00:00:00.000Z'");
    db.close();

    const contact = { disconnectAfterMs: 500, lookEveryMs: 20 };
    const startedAt = Date.now();
    const again = await startServer(config, withoutProcesses({ log: quiet, fleet: { contact } }));
    cleanups.push(() => again.close());
    const stored = () => again.ctx.services.fleet.get(machine.id);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stored().disconnectedAt).toBeNull();
    // It still has to come back within the time every machine gets.
    await until(() => expect(stored().disconnectedAt).not.toBeNull());
    expect(Date.parse(stored().disconnectedAt!) - startedAt).toBeGreaterThanOrEqual(500);
  });

  it("serves the machine API over the connection and nothing else of the runner", async () => {
    const runner = await start({ role: "runner" });
    const board = await fakeBoard();
    createConnectionFile(homeOf(runner)).write({
      url: board.url,
      token: "id.secret",
      board: board.identity,
    });
    const machine = await board.connection();
    expect(machine.authorization).toBe("Bearer id.secret");

    // Before the board has said who it is, it may ask who this is and nothing more.
    expect((await machine.ask(FLEET_DESCRIPTOR_PATH)).status).toBe(200);
    expect((await machine.ask(FLEET_STATUS_PATH)).status).toBe(404);
    expect((await statusOf(runner)).state).toBe("connecting");

    machine.send({
      type: "welcome",
      board: board.identity,
      protocolVersion: MACHINE_PROTOCOL_VERSION,
    });
    expect((await machine.ask(FLEET_STATUS_PATH)).status).toBe(200);
    expect((await statusOf(runner)).state).toBe("connected");
    for (const path of ["/api/settings", "/fleet/../api/settings", "/mcp", "/api/health", "//elsewhere/fleet/status"]) {
      expect({ path, status: (await machine.ask(path)).status }).toEqual({
        path,
        status: 404,
      });
    }
  });

  it("connects again by itself after the board was away, and the board uses it at once", async () => {
    const config = serverConfig();
    cleanups.push(() => removeFolder(config.homeDir));
    const first = await startServer(config, withoutProcesses({ log: quiet }));
    const runner = await start({ role: "runner" });
    connectTo(runner, first, (await credential(first)).token);
    const { id } = await connected(first);

    await first.close();
    await until(async () => expect((await statusOf(runner)).state).not.toBe("connected"));

    const second = await start({
      homeDir: config.homeDir,
      dbPath: config.dbPath,
      port: first.port,
    });
    expect((await connected(second)).id).toBe(id);
    expect((await statusOf(runner)).state).toBe("connected");
  });

  it("connects again by itself when the network drops the connection", async () => {
    const { board, line } = await behindLine();
    const runner = await start({ role: "runner" });
    connectTo(runner, board, board.ctx.services.devices.add({ kind: "runner", name: "engine" }).token, line.url);
    const { id } = await connected(board);

    line.cut();
    await until(async () => expect((await statusOf(runner)).state).not.toBe("connected"));
    await until(() => expect(machinesOf(board)[0]?.connection).not.toBe("connected"));
    expect((await connected(board)).id).toBe(id);
    expect((await statusOf(runner)).state).toBe("connected");
  });

  it("is handed a task over it, keeps no copy of it or any other, and what it says while cut off arrives", async () => {
    const { board, line } = await behindLine();
    const runner = await start({ role: "runner" });
    connectTo(runner, board, board.ctx.services.devices.add({ kind: "runner", name: "engine" }).token, line.url);
    const machine = await connected(board);
    const { fleetSync } = board.ctx.integrations;
    const { tasks } = board.ctx.services;
    const { projects } = board.ctx.services;
    const project = projects.create({ title: "Errands" });
    const projectId = project.id;
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const assigned = asOwner(() => tasks.create({ projectId, title: "For engine", plan }));
    const other = asOwner(() => tasks.create({ projectId, title: "Nobody's business", plan }));

    await asOwner(() => fleetSync.handOver(assigned.id, machine.id, "user"));
    tasks.addNote(other.id, "still the board's", "user");
    const there = runner.ctx.services;
    expect(tasks.detail(assigned.id).hold).toMatchObject({
      machineId: machine.id,
    });
    // The work comes with the task (ADR 0042): nothing of either is kept there.
    const everything = await (await ownFetch(`${runner.url}/api/board`)).text();
    expect(everything).not.toContain("For engine");
    expect(everything).not.toContain("Nobody's business");
    for (const id of [assigned.id, other.id]) expect(() => there.tasks.summary(id)).toThrow(/not found/i);

    // What the machine says while the connection is down arrives once it is back, as over any other route.
    line.cut();
    there.notifications.notify({
      kind: "sail_failed",
      taskId: null,
      title: "A run failed on engine",
      body: "exit 2",
      dedupeKey: "sail_failed:while-cut",
    });
    await until(() =>
      expect(board.ctx.services.notifications.list().items).toMatchObject([{ title: "A run failed on engine" }]),
    );

    await fleetSync.release(assigned.id, {}, "user");
    expect(tasks.detail(assigned.id).hold).toBeNull();
  });

  it("closes the connection when the credential is revoked, and doesn't let the machine back in", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const { token, device } = await credential(board);
    connectTo(runner, board, token);
    const machine = await connected(board);

    expect((await (await ownerBrowser(board))(`${DEVICES_PATH}/${device.id}`, { method: "DELETE" })).status).toBe(204);
    await until(async () => expect((await statusOf(runner)).error).toContain("revoked"));
    await board.ctx.integrations.fleet.check(machine.id);
    expect(machinesOf(board)[0]?.connection).toBe("unreachable");
    expect(machinesOf(board)[0]?.error).toContain("Its credential was revoked. Get a code under Add machine");

    // A new credential for the same machine takes the place of the revoked one: the machine stays itself.
    const next = await credential(board);
    connectTo(runner, board, next.token);
    const again = await connected(board);
    expect(again.id).toBe(machine.id);
    expect(again.routes).toEqual([{ kind: "socket", deviceId: next.device.id }]);
  });

  it("gives a credential to the first machine that uses it only", async () => {
    const board = await start({});
    const engine = await start({ role: "runner" });
    const { token } = await credential(board);
    connectTo(engine, board, token);
    const machine = await connected(board);

    const other = await start({ role: "runner" });
    connectTo(other, board, token);
    await until(async () => expect((await statusOf(other)).error).toContain("This credential is engine's"));
    expect(machinesOf(board)).toHaveLength(1);
    expect(machinesOf(board)[0]).toMatchObject({
      id: machine.id,
      connection: "connected",
    });
  });

  it("stops connecting when the board removes the machine, whose credential is then worth nothing", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const { token, device } = await credential(board);
    connectTo(runner, board, token);
    const machine = await connected(board);

    await board.ctx.integrations.fleet.remove(machine.id);
    expect(machinesOf(board)).toHaveLength(0);
    expect(board.ctx.services.devices.active(device.id)).toBe(false);
    await until(async () => expect(await statusOf(runner)).toMatchObject({ state: "off", url: null }));
    expect(existsSync(join(homeOf(runner), "connection.json"))).toBe(false);
  });

  // Windows has no mode bits: the file is as private as the user's profile folder.
  it.skipIf(process.platform === "win32")("keeps the credential in a file only the user can read", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    connectTo(runner, board, (await credential(board)).token);
    expect(statSync(join(homeOf(runner), "connection.json")).mode & 0o777).toBe(0o600);
    await connected(board);
    const settings = await ownFetch(`${runner.url}/api/settings`);
    expect(await settings.text()).not.toContain("connection");
  });
});

describe("the connect command", { timeout: 30_000 }, () => {
  const command = async (runner: RunningServer, args: string[], token = "", shown = false) => {
    const lines: string[] = [];
    const config = { ...(runner.ctx.config as Config) };
    const code = await runConnectCommand(args, {
      config,
      readSecret: () => Promise.resolve({ secret: `${token}\n`, shown }),
      out: (line) => lines.push(line),
    });
    expect(lines.join("\n")).not.toContain(token || "nothing was given");
    return { code, text: lines.join("\n") };
  };

  it("checks the credential with the board, has the runner connect, and can end it", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const { token, device } = await credential(board);
    expect(await command(runner, ["status"])).toMatchObject({
      code: 1,
      text: expect.stringContaining("no board"),
    });

    const done = await command(runner, [`${board.url}/some/page`], token);
    expect(done).toMatchObject({
      code: 0,
      text: expect.stringContaining("Connected."),
    });
    await connected(board);
    expect(await command(runner, ["status"])).toMatchObject({
      code: 0,
      text: expect.stringContaining(board.url),
    });

    expect((await command(runner, ["stop"])).code).toBe(0);
    await until(async () => expect((await statusOf(runner)).state).toBe("off"));
    // The machine's user ended it; the credential is still the board's to revoke.
    expect(board.ctx.services.devices.active(device.id)).toBe(true);
  });

  it("keeps nothing when the board turns the credential down or the address isn't safe", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const wrong = await command(runner, [board.url], "wrong.credential");
    expect(wrong).toMatchObject({
      code: 1,
      text: expect.stringContaining("doesn't accept that credential"),
    });
    const lan = await command(runner, ["http://192.168.1.20:4317"], "some.credential");
    expect(lan).toMatchObject({
      code: 1,
      text: expect.stringContaining("could be read on the way"),
    });
    expect(existsSync(join(homeOf(runner), "connection.json"))).toBe(false);
  });

  it("knows whether the board still takes a machine's credential, or can't say", async () => {
    const board = await start({});
    const { token, device } = await credential(board);
    const saved = { url: board.url, token };
    expect(await credentialWorks(saved)).toBe(true);
    board.ctx.services.devices.revoke(device.id);
    expect(await credentialWorks(saved)).toBe(false);
    await board.close();
    expect(await credentialWorks(saved)).toBeNull();
  });

  it("keeps a machine to one board", async () => {
    const [board, other] = [await start({}), await start({})];
    const runner = await start({ role: "runner" });
    await command(runner, [board.url], (await credential(board)).token);
    const second = await command(runner, [other.url], (await credential(other)).token);
    expect(second).toMatchObject({
      code: 1,
      text: expect.stringContaining("already works for another board"),
    });
    expect((await statusOf(runner)).url).toBe(board.url);
  });

  it("says how long a new credential waits when no runner runs to use it", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const { token } = await credential(board);
    await runner.close();
    const done = await command(runner, [board.url], token);
    expect(done).toMatchObject({
      code: 0,
      text: expect.stringContaining("Start it within 10 minutes"),
    });
  });

  describe("with a join code", () => {
    /** Runs it as the window has it typed: nothing is read, so it works without a terminal. */
    const withCode = async (runner: RunningServer, args: string[]) => {
      const lines: string[] = [];
      const code = await runConnectCommand(args, {
        config: { ...(runner.ctx.config as Config) },
        readSecret: () => Promise.reject(new Error("Nothing should be read")),
        out: (line) => lines.push(line),
      });
      return { code, text: lines.join("\n") };
    };
    const codeOf = (board: RunningServer) => board.ctx.services.joinCodes.create();

    it("joins Cortex, and joins it again as the same machine", async () => {
      const board = await startCortex();
      const runner = await start({ role: "runner" });
      runner.ctx.services.settings.update({ machineName: "engine" });
      const first = codeOf(board);
      const done = await withCode(runner, [board.url, first.code]);
      expect(done).toMatchObject({
        code: 0,
        text: expect.stringMatching(/as engine\.\nConnected\./),
      });
      const machine = await connected(board);
      expect(machine.name).toBe("engine");
      expect(board.ctx.services.joinCodes.get(first.id)).toMatchObject({
        state: "joined",
        machine: { id: machine.id, again: false },
      });
      const { credential: before } = await statusOf(runner);

      const second = codeOf(board);
      expect((await withCode(runner, [board.url, second.code.toLowerCase()])).code).toBe(0);
      await until(() => expect(board.ctx.services.joinCodes.get(second.id).state).toBe("joined"));
      expect(machinesOf(board)).toHaveLength(1);
      expect(await connected(board)).toMatchObject({
        id: machine.id,
        name: "engine",
      });
      const { devices } = board.ctx.services;
      expect(devices.active(before!)).toBe(false);
      // Ending the old connection doesn't end the new one, nor make the runner think it was turned away.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await statusOf(runner)).toMatchObject({
        state: "connected",
        error: null,
      });
    });

    it("sends its credential to prove a join again only to the address it is saved for (R2)", async () => {
      const board = await startCortex();
      const runner = await start({ role: "runner" });
      expect((await withCode(runner, [board.url, codeOf(board).code])).code).toBe(0);
      await connected(board);
      const { token } = createConnectionFile(homeOf(runner)).read()!;
      // Another address, which answers as the same board (its instance id is public) and keeps what it is sent.
      const seen: string[] = [];
      const relay = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString()));
        req.on("end", () => {
          seen.push(body);
          void (async () => {
            const answer = await ownFetch(`${board.url}${req.url}`, {
              method: req.method,
              headers: { "content-type": req.headers["content-type"] ?? "application/json" },
              ...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
            });
            res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "text/plain" });
            res.end(await answer.text());
          })();
        });
      });
      await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
      try {
        const elsewhere = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
        const refused = await withCode(runner, [elsewhere, codeOf(board).code]);
        expect(refused.code).toBe(1);
        expect(seen.join("\n")).not.toContain(token);
      } finally {
        relay.close();
      }
      expect(createConnectionFile(homeOf(runner)).read()).toMatchObject({ url: board.url, token });
    });

    it("asks for the code when there is none, and takes it or a credential from standard input", async () => {
      const board = await start({});
      const runner = await start({ role: "runner" });
      expect((await command(runner, [board.url], codeOf(board).code)).code).toBe(0);
      const other = await start({ role: "runner" });
      expect((await command(other, [board.url], (await credential(board, "laptop")).token)).code).toBe(0);
      expect(machinesOf(board)).toHaveLength(2);

      const nothing = await command(await start({ role: "runner" }), [board.url], "");
      expect(nothing).toMatchObject({
        code: 1,
        text: expect.stringContaining("Make one on the board under Add machine"),
      });
    });

    it("takes no credential as an argument, and nothing that can't be a code", async () => {
      const board = await start({});
      const runner = await start({ role: "runner" });
      const { token } = await credential(board);
      const told = await withCode(runner, [board.url, token]);
      expect(told).toMatchObject({
        code: 1,
        text: expect.stringContaining("That is a credential, not a code"),
      });
      expect(told.text).not.toContain(token);
      // Nor typed at the prompt, which shows it.
      expect(await command(runner, [board.url], token, true)).toMatchObject({
        code: 1,
        text: expect.stringContaining("it stays on this screen"),
      });
      for (const wrong of ["K7P4", "K7P4-9QXM-22", "K7P4/9QXM", "https"]) {
        expect(await withCode(runner, [board.url, wrong])).toMatchObject({
          code: 1,
          text: expect.stringContaining("That isn't a code"),
        });
      }
      expect((await withCode(runner, ["status", "K7P4-9QXM"])).code).toBe(2);
      expect((await withCode(runner, [board.url, "K7P4", "9QXM"])).code).toBe(2);
      expect(existsSync(join(homeOf(runner), "connection.json"))).toBe(false);
    });

    it("doesn't spend the code on a machine that works for another board", async () => {
      const [board, other] = [await start({}), await start({})];
      const runner = await start({ role: "runner" });
      await withCode(runner, [board.url, codeOf(board).code]);
      const { id, code } = codeOf(other);
      expect(await withCode(runner, [other.url, code])).toMatchObject({
        code: 1,
        text: expect.stringContaining("already works for another board"),
      });
      expect(other.ctx.services.joinCodes.get(id).state).toBe("waiting");
      expect((await statusOf(runner)).url).toBe(board.url);
      await withCode(runner, ["stop"]);
      expect((await withCode(runner, [other.url, code])).code).toBe(0);
    });

    it("says what to do about a code that isn't good, a board that isn't there and one that isn't ours", async () => {
      const board = await start({});
      const runner = await start({ role: "runner" });
      const { code } = codeOf(board);
      codeOf(board);
      const says = async (url: string, text: string) =>
        expect(await withCode(runner, [url, code])).toMatchObject({
          code: 1,
          text: expect.stringContaining(text),
        });
      await says(board.url, "wrong, already used or expired. Make a new one on the board");
      await says("http://192.168.1.20:4317", "could be read on the way");
      const page = await listening((_request, res) => res.end("<html>"));
      await says(page, "Is the address right, and the board up to date?");
      const away = await start({});
      await away.close();
      await says(away.url, "Nothing answers at");
      expect(existsSync(join(homeOf(runner), "connection.json"))).toBe(false);
    });

    it("doesn't follow a redirect with the code, and gives it up when the answer got lost", async () => {
      const runner = await start({ role: "runner" });
      const asked: string[] = [];
      const info = {
        id: BRAND.id,
        instanceId: randomUUID(),
        protocolVersion: MACHINE_PROTOCOL_VERSION,
      };
      const elsewhere = await listening((request, res) => {
        asked.push(request.method!);
        res.end(JSON.stringify(info));
      });
      const moved = await listening((_request, res) => res.writeHead(302, { location: elsewhere }).end());
      expect((await withCode(runner, [moved, "K7P4-9QXM"])).code).toBe(1);
      expect(asked).toEqual([]);

      const cut = await listening((request, res) =>
        request.method === "POST" ? void request.socket.destroy() : void res.end(JSON.stringify(info)),
      );
      expect(await withCode(runner, [cut, "K7P4-9QXM"])).toMatchObject({
        code: 1,
        text: expect.stringContaining("the code may be used up"),
      });
    });
  });
});

describe("a connection the user stopped while it was being made", { timeout: 30_000 }, () => {
  it("stays stopped when the board's welcome arrives after, and its file stays gone", async () => {
    const sockets = new WebSocketServer({ noServer: true });
    const opened = new Promise<WebSocket>((resolve) => sockets.once("connection", resolve));
    const url = await listening(undefined, (server) =>
      server.on("upgrade", (request, socket, head) =>
        sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws)),
      ),
    );
    const config = serverConfig({ role: "runner" });
    cleanups.push(() => rmSync(config.homeDir, { recursive: true, force: true }));
    const file = createConnectionFile(config.homeDir);
    // Renamed since, so the welcome would be written back to the file.
    file.write({ board: { instanceId: randomUUID(), name: "Cortex" }, url, token: "fake.token" });
    const board = { instanceId: randomUUID(), name: "Cortex, renamed" };
    const link = createOutward({
      file,
      serve: async () => new Response(),
      log: { info() {}, warn() {} },
      fileCheckMs: 60_000,
    });
    cleanups.push(() => link.close());
    link.start();
    const ws = await opened;
    expect(
      await runConnectCommand(["stop"], {
        config,
        out: () => {},
        readSecret: () => Promise.reject(new Error("stop asks for no code")),
      }),
    ).toBe(0);
    ws.send(encodeFrame({ type: "welcome", board, protocolVersion: MACHINE_PROTOCOL_VERSION, asks: true }));
    await new Promise((resolve) => ws.once("close", resolve));
    expect(file.read()).toBeNull();
    expect(link.status().state).toBe("off");
  });
});

describe("a connection nobody answers on", { timeout: 30_000 }, () => {
  it("is ended by the pings, which a machine that slept leaves unanswered", async () => {
    const sockets = new WebSocketServer({ noServer: true, autoPong: false });
    const url = await listening(undefined, (server) =>
      server.on("upgrade", (request, socket, head) => sockets.handleUpgrade(request, socket, head, () => {})),
    );
    const ws = new WebSocket(url.replace(/^http/, "ws"));
    cleanups.push(() => ws.terminate());
    const asked = vi.fn<() => void>();
    keepAlive(ws, 40, asked);
    await new Promise((resolve) => ws.once("close", resolve));
    expect(asked).toHaveBeenCalled();
  });

  it("outlives a message that takes longer to arrive than the pings wait", async () => {
    const message = Buffer.alloc(64 * 1024, 1);
    const sockets = new WebSocketServer({ noServer: true });
    const url = await listening(undefined, (server) =>
      server.on("upgrade", (request, socket, head) =>
        sockets.handleUpgrade(request, socket, head, (accepted) => accepted.send(message)),
      ),
    );
    // A slow line: what the board sends comes through in pieces, in order, over ten ping intervals.
    const line = createTcpServer((near) => {
      const far = connect(Number(new URL(url).port), "127.0.0.1");
      let held = Buffer.alloc(0);
      far.on("data", (chunk: Buffer) => (held = Buffer.concat([held, chunk])));
      const drip = setInterval(() => {
        near.write(held.subarray(0, 1024));
        held = held.subarray(1024);
      }, 10);
      near.pipe(far);
      for (const end of [near, far]) {
        end.on("error", () => {});
        end.on("close", () => {
          clearInterval(drip);
          near.destroy();
          far.destroy();
        });
      }
    });
    await new Promise<void>((resolve) => void line.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => void line.close());
    const ws = new WebSocket(`ws://127.0.0.1:${(line.address() as AddressInfo).port}`);
    cleanups.push(() => ws.terminate());
    const asked = vi.fn<() => void>();
    keepAlive(ws, 60, asked);
    const got = await new Promise<number>((resolve, reject) => {
      ws.once("message", (data) => resolve(bytesOf(data).length));
      ws.once("close", () => reject(new Error("closed before the message was in")));
    });
    expect(got).toBe(message.length);
    expect(asked.mock.calls.length).toBeGreaterThan(3);
  });
});

describe("the path machines connect at", { timeout: 30_000 }, () => {
  it("says whose board it is to a machine's credential, and nothing to anyone else", async () => {
    const board = await start({});
    const { token, device } = await credential(board);
    const url = `${board.url}${FLEET_CONNECT_PATH}`;
    const res = await ownFetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(FleetConnectInfo.parse(await res.json())).toMatchObject({
      id: BRAND.id,
      board: { instanceId: board.ctx.instanceId },
      device: { id: device.id, name: "engine" },
    });
    expect((await ownFetch(url)).status).toBe(401);
    expect((await ownFetch(url, { headers: { authorization: "Bearer nobody.knows" } })).status).toBe(401);
    expect((await ownFetch(`${url}?token=${token}`)).status).toBe(401);
    // A page of another site is never a machine, whatever it was given.
    const page = await ownFetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: "https://elsewhere.example",
      },
    });
    expect(page.status).toBe(403);
  });

  it("refuses an upgrade without a credential, and one for any other path", async () => {
    const board = await start({});
    const { token } = await credential(board);
    expect(await upgradeStatus(`${board.url}${FLEET_CONNECT_PATH}`)).toBe(401);
    expect(await upgradeStatus(`${board.url}/api/board`, token)).not.toBe(101);
  });
});

describe("a machine of a board in the cloud", { timeout: 30_000 }, () => {
  it("connects with a credential the owner made, and only a machine's", async () => {
    const cortex = await startCortex();
    const runner = await start({ role: "runner" });
    const { devices } = cortex.ctx.services;
    const client = devices.add({ kind: "client", name: "agent" });
    expect(await upgradeStatus(`${cortex.url}${FLEET_CONNECT_PATH}`, client.token)).toBe(403);

    connectTo(runner, cortex, devices.add({ kind: "runner", name: "engine" }).token);
    const machine = await connected(cortex);
    expect(machine.name).toBe("engine");
  });

  it("works on a project the board knows by its repository's address alone, in the machine's own clone", async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "cloud-machine-")));
    cleanups.push(() => removeFolder(home));
    const folder = join(home, "app");
    mkdirSync(folder);
    git(folder, "init", "--quiet");
    git(folder, "remote", "add", "origin", "git@github.com:Acme/App.git");

    const cortex = await startCortex();
    const runner = await start({ role: "runner", userHome: home });
    connectTo(runner, cortex, cortex.ctx.services.devices.add({ kind: "runner", name: "engine" }).token);
    const machine = await connected(cortex);
    const { projects, tasks } = cortex.ctx.services;
    const { fleetSync, machineProjects } = cortex.ctx.integrations;
    const project = projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const task = asOwner(() => tasks.create({ projectId: project.id, title: "For engine", plan }));

    await until(() => expect(machineProjects.state(machine.id, project.id)).not.toBe("unknown"));
    await expect(fleetSync.handOver(task.id, machine.id, "user")).rejects.toThrow(/folder/);
    await machineProjects.set(machine.id, project.id, folder);
    await fleetSync.handOver(task.id, machine.id, "user");
    const there = runner.ctx.services;
    // The machine's project is the folder chosen, and the task stays Cortex's alone (ADR 0042).
    expect(there.projects.list().map((p) => p.workspaceRoot)).toContain(folder);
    expect(() => there.tasks.summary(task.id)).toThrow(/not found/i);

    // A thread on it is the machine's T3 Code's to start, which says it isn't running here.
    await expect(cortex.ctx.integrations.t3LaunchOptions(task.id)).rejects.toThrow("On engine: T3 Code is not running");
    // A custom hand-off goes there too, though a cloud board has no T3 Code of its own to add as a provider.
    const handoff = {
      id: "shape",
      name: "Shape it",
      prompt: "{{task}}",
      target: "t3-code" as const,
      skipDialog: true,
    };
    cortex.ctx.services.settings.update({
      customHandoffs: [
        {
          ...handoff,
          model: "inherit",
          workspace: "new_worktree",
          projectIds: null,
        },
      ],
    });
    await expect(
      asOwner(() => cortex.ctx.integrations.startCustomHandoff(task.id, "shape", {}, "user")),
    ).rejects.toThrow("On engine: T3 Code is not running");
    // One in Backlog that is set to run there is handed over by the launch; one that stays has nowhere to run.
    leaveUnplaced(cortex.ctx.services, project.id);
    const chosen = asOwner(() => tasks.create({ projectId: project.id, title: "Chosen" }));
    await expect(cortex.ctx.integrations.t3LaunchOptions(chosen.id)).rejects.toMatchObject({ code: "NEEDS_RUNNER" });
    asOwner(() => tasks.setRunOn(chosen.id, machine.id, "user"));
    await expect(cortex.ctx.integrations.t3LaunchOptions(chosen.id)).rejects.toThrow("T3 Code isn't running on engine");
    // A session goes there as a thread does: the machine starts it by itself.
    await expect(cortex.ctx.integrations.moveCheck(chosen.id, machine.id, "session")).resolves.toMatchObject({
      refusal: null,
    });
  });
});

describe("a task of a board in the cloud and the machine it runs on", { timeout: 30_000 }, () => {
  /** A cloud board with one project, and a machine by each name with the project's folder set up (`without`: not) and
   *  an agent signed in (`signedOut`: not). With `holdRuns` the machines' Sail runs start nothing and keep going until
   *  the test ends: one that fails frees its room, and a real one's processes keep the machine's folder, which Windows
   *  can't remove while they run. */
  async function cloudWith(
    names: string[],
    without: string[] = [],
    signedOut: string[] = [],
    holdRuns: boolean | "until-failed" = false,
  ) {
    let release!: () => void;
    const going = new Promise<void>((resolve) => (release = resolve));
    // "until-failed": held until failRuns(), then each fails, as a run that won't start there does.
    let failed!: () => void;
    const failing = new Promise<void>((resolve) => (failed = resolve));
    const sailRunner: Runner | undefined = holdRuns
      ? {
          start: async () => {
            if (holdRuns === "until-failed") {
              await failing;
              throw new Error("It won't start here");
            }
            await going;
            return { runner: "headless", result: "Done" };
          },
        }
      : undefined;
    // With its pollers, which Sail is one of.
    const cortex = await startCortex({}, { pollers: true });
    const { services, integrations } = cortex.ctx;
    services.settings.update({
      providers: [{ id: "claude-code", enabled: true, cliPath: null }],
    });
    const project = services.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const machines: Record<string, { id: string; runner: RunningServer; leave: () => Promise<void> }> = {};
    for (const name of names) {
      const home = realpathSync.native(mkdtempSync(join(tmpdir(), "cloud-machine-")));
      cleanups.push(() => removeFolder(home));
      const folder = join(home, "app");
      mkdirSync(folder);
      git(folder, "init", "--quiet");
      git(folder, "remote", "add", "origin", "git@github.com:acme/app.git");
      // Signed in to an agent, which a machine needs before Sail hands it anything.
      const logins = {
        find: (command: string) => (command === "claude" ? "/usr/bin/claude" : null),
        run: () =>
          Promise.resolve({
            code: signedOut.includes(name) ? 1 : 0,
            stdout: "",
            stderr: "",
          }),
      };
      const { runnerHost } = outwardEvery({ heartbeatEveryMs: 30_000 });
      const runner = await start(
        { role: "runner", userHome: home },
        {
          runnerHost: { ...runnerHost, logins },
          ...(sailRunner ? { sailRunner } : {}),
        },
      );
      connectTo(runner, cortex, services.devices.add({ kind: "runner", name }).token);
      const { id } = await vi.waitFor(() => {
        const machine = machinesOf(cortex).find((m) => m.name === name && m.connection === "connected");
        expect(machine).toBeDefined();
        return machine!;
      }, 10_000);
      await until(() => expect(integrations.machineProjects.state(id, project.id)).not.toBe("unknown"));
      if (!without.includes(name)) await integrations.machineProjects.set(id, project.id, folder);
      const leave = async () => {
        await runner.close();
        await until(() => expect(machinesOf(cortex).find((m) => m.id === id)?.connection).not.toBe("connected"));
      };
      machines[name] = { id, runner, leave };
    }
    // Before the servers close: cleanups run last first.
    cleanups.push(() => (release(), failed()));
    services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" });
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const planned = (title: string, runOn: string | null) =>
      asOwner(() => {
        const task = asOwner(() => services.tasks.create({ projectId: project.id, title, plan }));
        if (runOn) services.tasks.setRunOn(task.id, runOn, "user");
        services.tasks.update(task.id, { sail: true }, "user");
        return task.id;
      });
    /** Long enough for a pass over the board as it now is. */
    const passes = async () => {
      integrations.sailPass();
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    const holder = (id: string) => services.tasks.summary(id).hold?.machineName ?? null;
    /** Whether a run of the task went to the machine: it keeps no copy of it (ADR 0042), only the runs it was sent. */
    const has = (name: string, id: string) => {
      const there = machines[name]!.runner.ctx.services;
      expect(() => there.tasks.summary(id), `${name} has a copy of the task`).toThrow(/not found/i);
      return services.sail.runsForTask(id, 20).some((run) => there.sail.adopted(run.id) !== null);
    };
    return {
      cortex,
      services,
      integrations,
      project,
      machines,
      planned,
      passes,
      holder,
      has,
      failRuns: failed,
    };
  }

  it("goes to the machine it is set to run on when Sail starts it, and to no other", async () => {
    const { services, project, machines, planned, passes, holder, has, integrations } = await cloudWith(
      ["bridge", "engine"],
      [],
      [],
      true,
    );
    services.sail.setMachineLimits(machines.engine!.id, { maxConcurrent: 2 });
    const onBridge = planned("For bridge", machines.bridge!.id);
    const onEngine = planned("For engine", machines.engine!.id);
    integrations.sailPass();
    await until(() => expect([holder(onBridge), holder(onEngine)]).toEqual(["bridge", "engine"]));
    await until(() => expect([has("bridge", onBridge), has("engine", onBridge)]).toEqual([true, false]));
    await until(() => expect([has("bridge", onEngine), has("engine", onEngine)]).toEqual([false, true]));

    // Without a machine it waits on the board, flagged, until its project gets a default.
    leaveUnplaced(services, project.id);
    const nobody = planned("For nobody yet", null);
    await passes();
    expect(holder(nobody)).toBeNull();
    expect(services.sail.runsForTask(nobody, 10)).toEqual([]);
    expect(services.tasks.summary(nobody).attention).toMatchObject([{ kind: "choose_machine" }]);
    asOwner(() => services.projects.update(project.id, { runOn: machines.engine!.id }));
    expect(services.tasks.summary(nobody).attention).toEqual([]);
    await until(() => expect(holder(nobody)).toBe("engine"));
  });

  it("goes to the only machine with nobody choosing one", async () => {
    const { services, planned, holder, integrations } = await cloudWith(["engine"], [], [], true);
    const id = planned("For nobody yet", null);
    expect(services.tasks.summary(id).attention).toEqual([]);
    integrations.sailPass();
    await until(() => expect(holder(id)).toBe("engine"));
  });

  // U1: with one machine, "Choose a machine" was said in Needs attention as well as on the card.
  it("leaves a task kept off machines out of Needs attention when the board has one machine", async () => {
    const { services, planned, passes, holder } = await cloudWith(["engine"], [], [], true);
    const kept = planned("Stays here", RUN_HERE);
    await passes();
    expect(holder(kept)).toBeNull();
    expect(services.tasks.summary(kept).attention).toEqual([]);
  });

  it("fixes a stuck pull request of a task on no machine on the machine it would run on", async () => {
    const { services, machines, project, passes, holder, has } = await cloudWith(["engine"], [], [], true);
    asOwner(() => services.projects.update(project.id, { runOn: machines.engine!.id }));
    // Cortex's own Sail fixes and reviews a task's PR, sending the run where the task runs (ADR 0042).
    for (const key of [SAIL_FIX_PRS, SAIL_REVIEW_PRS]) services.sail.setScope("board", null, key, { mode: "on" });
    const plan = {
      phases: [
        {
          title: "Build",
          steps: [{ title: "Write it", status: "done" as const }],
        },
      ],
    };
    const { id } = asOwner(() => services.tasks.create({ projectId: project.id, title: "Stuck", plan }));
    asOwner(() => services.tasks.update(id, { sail: true }, "user"));
    asOwner(() => services.tasks.move(id, { status: "review" }, "user"));
    const link = services.links.add(id, { value: "https://github.com/acme/app/pull/5" }, "agent");
    services.links.setSnapshot(link.id, {
      state: "open",
      title: "Stuck",
      checks: "failing",
      reviewDecision: null,
      mergeable: "conflicting",
      headRef: "feature",
      headOid: "abc",
      updatedAt: new Date().toISOString(),
    });
    expect(services.tasks.summary(id).attention.map((a) => a.kind)).toEqual(["pr_checks_failing", "pr_conflict"]);

    await passes();
    await until(() => expect(has("engine", id)).toBe(true));
    expect(services.sail.runsForTask(id, 20)).toMatchObject([{ automation: SAIL_FIX_PRS, sentTo: { name: "engine" } }]);
    // Sent, not handed over: the task is on no machine until something starts it on one.
    expect(holder(id)).toBeNull();
  });

  it("has its pull request fixed on the machine whose agent started it, not on its project's", async () => {
    const { cortex, services, machines, project, passes, holder, has } = await cloudWith(
      ["bridge", "engine"],
      [],
      [],
      true,
    );
    asOwner(() => services.projects.update(project.id, { runOn: machines.bridge!.id }));
    services.sail.setScope("board", null, SAIL_FIX_PRS, { mode: "on" });
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it", status: "done" as const }] }] };
    const { id } = asOwner(() => services.tasks.create({ projectId: project.id, title: "Stuck", plan }));
    const moved = await cortex.ctx.integrations.fleetSync.ask(machines.engine!.id, "callTool", {
      name: "move_task",
      arguments: { task: id, status: "review" },
      actor: "claude-code",
    });
    expect(moved).toMatchObject({ isError: false });
    expect(holder(id)).toBe("engine");
    const link = services.links.add(id, { value: "https://github.com/acme/app/pull/5" }, "agent");
    services.links.setSnapshot(link.id, {
      state: "open",
      title: "Stuck",
      checks: "failing",
      reviewDecision: null,
      mergeable: "conflicting",
      headRef: "feature",
      headOid: "abc",
      updatedAt: new Date().toISOString(),
    });
    asOwner(() => services.tasks.update(id, { sail: true }, "user"));
    // A held task waits until its machine's log has been read since the board started, so one pass may be too early.
    await until(() => expect(cortex.ctx.integrations.heldFreshness.settled(machines.engine!.id)).toBe(true));
    await passes();
    await until(() => expect(has("engine", id)).toBe(true));
    expect(has("bridge", id)).toBe(false);
    expect(services.sail.runsForTask(id, 20)).toMatchObject([{ automation: SAIL_FIX_PRS }]);
  });

  it("stays on the board when a machine is picked, and can change it until it starts", async () => {
    const { services, integrations, machines, project, holder, has, passes } = await cloudWith(["bridge", "engine"]);
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const { id } = asOwner(() => services.tasks.create({ projectId: project.id, title: "Picked", plan }));
    await asOwner(() => integrations.chooseRunOn(id, machines.bridge!.id, "user"));
    await passes();
    expect([holder(id), has("bridge", id)]).toEqual([null, false]);
    // Only a task Sail may start asks for a machine under Needs attention.
    expect(services.tasks.summary(id).attention).toEqual([]);

    await machines.engine!.leave();
    expect((await asOwner(() => integrations.chooseRunOn(id, machines.engine!.id, "user"))).runOn).toBe(
      machines.engine!.id,
    );
    asOwner(() => services.tasks.update(id, { title: "Renamed while engine is away" }, "user"));
    expect(services.tasks.detail(id)).toMatchObject({
      title: "Renamed while engine is away",
      hold: null,
    });
    await asOwner(() => integrations.chooseRunOn(id, machines.bridge!.id, "user"));
    asOwner(() => services.tasks.update(id, { sail: true }, "user"));
    await until(() => expect(holder(id)).toBe("bridge"));
    await until(() => expect(has("bridge", id)).toBe(true));
    await expect(integrations.chooseRunOn(id, machines.engine!.id, "user")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("goes nowhere until the user approves it", async () => {
    const { services, machines, project, holder, passes, integrations } = await cloudWith(["engine"]);
    const engine = machines.engine!;
    // Made and flagged by an agent, so nobody has read it yet.
    const agent = <T>(fn: () => T): T => asRequester({ kind: "client", id: "agent", name: "laptop" }, fn);
    const versionOf = (taskId: string) => services.tasks.summary(taskId).gate!.version!;
    const make = (title: string) =>
      agent(() => {
        const plan = {
          phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
        };
        const { id } = services.tasks.create({
          projectId: project.id,
          title,
          plan,
          sail: true,
        });
        services.tasks.setRunOn(id, engine.id, "agent");
        return id;
      });
    const id = make("From an agent");
    await passes();
    expect([holder(id), services.sail.runsForTask(id, 10)]).toEqual([null, []]);
    await expect(integrations.fleetSync.handOver(id, engine.id, "sail")).rejects.toMatchObject({
      code: "NEEDS_APPROVAL",
    });
    const connector = { kind: "connector" as const, id: "c", name: "Claude" };
    asRequester(connector, () => services.approvals.approve(id, versionOf(id)));
    await until(() => expect(holder(id)).toBe("engine"));
    // Approved on Cortex, which starts it there: the machine keeps no copy to approve (ADR 0042).
    expect(() => engine.runner.ctx.services.tasks.summary(id)).toThrow(/not found/i);
  });

  it("goes to another machine on the owner's word alone, and stays approved there", async () => {
    const { services, machines, planned, integrations, holder } = await cloudWith(["engine", "bridge"]);
    const { engine, bridge } = machines as Record<"engine" | "bridge", (typeof machines)[string]>;
    const agent = <T>(fn: () => T): T => asRequester({ kind: "client", id: "agent", name: "laptop" }, fn);
    services.sail.setScope("board", null, SAIL_START_PLANNED, {
      mode: "off",
    });
    const id = planned("Held", engine.id);
    await integrations.fleetSync.handOver(id, engine.id, "user");
    await engine.leave();
    await expect(agent(() => integrations.fleetSync.reassign(id, bridge.id, "user"))).rejects.toMatchObject({
      code: "NEEDS_APPROVAL",
      message: "Only the user moves #1 to another machine, signed in on the board",
    });
    expect(holder(id)).toBe("engine");

    await asOwner(() => integrations.fleetSync.reassign(id, bridge.id, "user"));
    expect([holder(id), services.tasks.summary(id).gate?.needed]).toEqual(["bridge", false]);
    // Back from there it is where the owner put it, which is no change of machine.
    await agent(() => integrations.fleetSync.release(id, {}, "agent"));
    agent(() => services.tasks.update(id, { labels: ["ui"] }, "agent"));
    expect([holder(id), services.tasks.summary(id).gate?.needed]).toEqual([null, false]);
  });

  it("goes to another project as whoever asked for that, not as whoever takes it back", async () => {
    const { services, machines, project, holder, integrations } = await cloudWith(["engine"]);
    const agent = <T>(fn: () => T): T => asRequester({ kind: "client", id: "agent", name: "laptop" }, fn);
    const other = services.projects.create({
      title: "Else",
      repository: "github.com/acme/else",
    });
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const moves = [
      { asks: agent, takesBack: asOwner, needed: true },
      { asks: asOwner, takesBack: agent, needed: false },
    ];
    for (const { asks, takesBack, needed } of moves) {
      const { id } = asOwner(() =>
        services.tasks.create({
          projectId: project.id,
          title: "Moving",
          plan,
        }),
      );
      await integrations.fleetSync.handOver(id, machines.engine!.id, "user");
      expect(holder(id)).toBe("engine");
      asks(() => services.tasks.update(id, { projectId: other.id }, "user"));
      await takesBack(() => integrations.fleetSync.release(id, { force: false }, "user")).catch(() => {});
      await until(() => expect(services.tasks.summary(id).projectId).toBe(other.id));
      expect(services.tasks.summary(id).gate?.needed).toBe(needed);
    }
  });

  it("waits for its machine, with no run spent and no other one taking it", async () => {
    const { services, machines, planned, passes, holder, integrations, project } = await cloudWith(
      ["bridge", "engine", "laptop", "tower"],
      ["laptop"],
      ["tower"],
    );
    await machines.engine!.leave();
    const waiting = planned("Waits for engine", machines.engine!.id);
    await passes();
    expect(holder(waiting)).toBeNull();
    expect(services.sail.runsForTask(waiting, 10)).toEqual([]);
    expect(services.tasks.summary(waiting).attention).toEqual([]);
    expect(integrations.fleet.waitFor(machines.engine!.id, project)).toMatchObject({
      reason: "offline",
      detail: "engine is offline",
    });
    expect(integrations.fleet.waitFor(machines.laptop!.id, project)).toMatchObject({
      reason: "not-set-up",
      detail: "App isn't set up on laptop",
    });
    expect(integrations.fleet.waitFor(machines.tower!.id, project)).toMatchObject({
      reason: "signed-out",
      detail: "No agent is signed in on tower",
    });
    expect(integrations.fleet.waitFor(machines.bridge!.id, project)).toBeNull();
    // The other machine is free to be chosen instead.
    await asOwner(() => integrations.chooseRunOn(waiting, machines.bridge!.id, "user"));
    await until(() => expect(holder(waiting)).toBe("bridge"));
  });

  it("is handed over by a session started on it in Planned", async () => {
    const { services, integrations, project, machines } = await cloudWith(["engine"]);
    leaveUnplaced(services, project.id);
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const { id } = asOwner(() =>
      services.tasks.create({
        projectId: project.id,
        title: "By hand",
        plan,
      }),
    );
    await expect(integrations.t3LaunchOptions(id)).rejects.toMatchObject({
      code: "NEEDS_RUNNER",
    });
    await asOwner(() => integrations.chooseRunOn(id, machines.engine!.id, "user"));
    await expect(integrations.t3LaunchOptions(id)).rejects.toThrow("T3 Code isn't running on engine");
  });

  it("starts nothing until a provider is switched on, which the machine then works by", async () => {
    const { services, integrations, machines, planned, passes, holder, project } = await cloudWith(
      ["engine", "tower"],
      [],
      ["tower"],
    );
    services.settings.update({ providers: [] });
    const id = planned("On a fresh board", machines.engine!.id);
    await passes();
    expect([holder(id), services.sail.runsForTask(id, 10)]).toEqual([null, []]);
    expect(integrations.fleet.waitFor(machines.engine!.id, project)).toMatchObject({ reason: "no-provider" });

    services.settings.update({
      providers: [{ id: "claude-code", enabled: true, cliPath: null }],
    });
    expect(integrations.fleet.waitFor(machines.tower!.id, project)).toMatchObject({ reason: "signed-out" });
    await until(() => expect(holder(id)).toBe("engine"));
    // The task Cortex sent, by the provider the machine was sent.
    const there = machines.engine!.runner.ctx.services;
    await until(() => expect(there.settings.get().providers).toMatchObject([{ id: "claude-code", enabled: true }]));
    expect(resolveOperationModel("taskRun", { task: services.tasks.summary(id) }, there.settings.get())).toMatchObject({
      ok: true,
      provider: "claude-code",
    });
  });

  it("gives a machine only as many tasks as it has room for, and keeps the rest free to change", async () => {
    // Starts that keep going: one that failed would free its room (the next test), however slow the machine is.
    const { services, integrations, machines, planned, passes, holder } = await cloudWith(
      ["bridge", "engine"],
      [],
      [],
      true,
    );
    services.sail.setMachineLimits(machines.engine!.id, { maxConcurrent: 2 });
    const ids = ["One", "Two", "Three", "Four"].map((title) => planned(title, machines.engine!.id));
    const held = () => ids.filter((id) => holder(id) === "engine");
    await until(() => expect(held()).toEqual(ids.slice(0, 2)));
    await passes();
    expect(held()).toEqual(ids.slice(0, 2));
    expect(services.sail.runsForTask(ids[2]!, 10)).toEqual([]);

    // One that waits is still the board's to send elsewhere.
    await asOwner(() => integrations.chooseRunOn(ids[2]!, machines.bridge!.id, "user"));
    await until(() => expect(holder(ids[2]!)).toBe("bridge"));
    expect(holder(ids[3]!)).toBeNull();
    // More room, and the next one goes.
    services.sail.setMachineLimits(machines.engine!.id, { maxConcurrent: 3 });
    await until(() => expect(holder(ids[3]!)).toBe("engine"));
  });

  it("frees a machine's room when a task it was handed won't start there", async () => {
    const { services, machines, planned, passes, holder, failRuns } = await cloudWith(
      ["engine"],
      [],
      [],
      "until-failed",
    );
    services.sail.setMachineLimits(machines.engine!.id, { maxConcurrent: 1 });
    const first = planned("First", machines.engine!.id);
    await until(() => expect(holder(first)).toBe("engine"));
    const second = planned("Second", machines.engine!.id);
    await passes();
    expect(holder(second)).toBeNull();
    // Not tried again: the next one takes the room its failed start leaves.
    asOwner(() => services.tasks.update(first, { sail: false }, "user"));
    failRuns();
    await until(() => expect(holder(second)).toBe("engine"));
  });

  it("follows the limit the board keeps for each machine", async () => {
    const { services, machines } = await cloudWith(["bridge", "engine"]);
    services.sail.setMachineLimits(machines.bridge!.id, {
      maxConcurrent: 10,
    });
    services.sail.setMachineLimits(machines.engine!.id, { maxConcurrent: 2 });
    const limitOn = (name: string) => machines[name]!.runner.ctx.services.sail.engine().maxConcurrent;
    await until(() => expect([limitOn("bridge"), limitOn("engine")]).toEqual([10, 2]));
    services.sail.setMachineLimits(machines.engine!.id, { maxConcurrent: 3 });
    await until(() => expect([limitOn("bridge"), limitOn("engine")]).toEqual([10, 3]));
  });
});

describe("a wiped machine of a board in the cloud", { timeout: 60_000 }, () => {
  it("gets its place back: approvals, what it had started, and no way in for the old install, across a restart", async () => {
    const config = serverConfig({
      role: "cortex",
      signIn: {
        provider: { kind: "stand-in" },
        ownerEmail: STAND_IN_OWNER,
        origin: null,
        cookieSecret: "a cookie secret that only tests use",
      },
    });
    cleanups.push(() => removeFolder(config.homeDir));
    const first = await startServer(config, withoutProcesses({ log: quiet }));
    const { services, integrations } = first.ctx;
    const project = services.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const repo = createGitFixture();
    cleanups.push(() => repo.cleanup());
    // Its origin goes by the project's address, and git fetches and pushes to the folder.
    const folder = join(repo.root, "fresh-app");
    git(repo.root, "clone", "--quiet", repo.origin, folder);
    git(folder, "config", `url.${repo.origin}.insteadOf`, "git@github.com:acme/app.git");
    git(folder, "remote", "set-url", "origin", "git@github.com:acme/app.git");

    const joins = async (board: RunningServer) => {
      const runner = await start({ role: "runner", userHome: repo.root }, { sailGit: defaultRunGit });
      runner.ctx.services.settings.update({ machineName: "engine" });
      const { code, id } = board.ctx.services.joinCodes.create();
      const out = {
        out: () => {},
        readSecret: () => Promise.reject(new Error("Nothing should be read")),
      };
      expect(
        await runConnectCommand([board.url, code], {
          config: runner.ctx.config as Config,
          ...out,
        }),
      ).toBe(0);
      await until(() => expect(board.ctx.services.joinCodes.get(id).state).toBe("joined"));
      return {
        runner,
        id: board.ctx.services.joinCodes.get(id).machine!.id!,
        code: id,
      };
    };
    const copied = {
      id: project.id,
      title: "App",
      remote: "github.com/acme/app",
      remoteUrl: "git@github.com:acme/app.git",
    };
    /** The project's folder on the machine, and the board knowing of it. */
    const setUp = async (board: RunningServer, machine: { runner: RunningServer; id: string }) => {
      await machine.runner.ctx.services.workingCopies.setCheckout(copied, folder);
      await board.ctx.integrations.fleet.check(machine.id);
      await until(() => expect(board.ctx.integrations.machineProjects.state(machine.id, project.id)).toBe("ready"));
    };
    const old = await joins(first);
    await setUp(first, old);
    const oldToken = createConnectionFile(homeOf(old.runner)).read()!.token;
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const planned = (title: string, runOn: string) =>
      asOwner(() => {
        const { id } = services.tasks.create({
          projectId: project.id,
          title,
          plan,
        });
        services.tasks.setRunOn(id, runOn, "user");
        return id;
      });
    const waiting = planned("Not started", old.id);
    const begun = planned("Started", old.id);
    await integrations.fleetSync.handOver(begun, old.id, "user");
    services.tasks.move(begun, { status: "in_progress" }, "claude");
    await old.runner.close();
    await until(() => expect(machinesOf(first)[0]?.connection).not.toBe("connected"));

    const fresh = await joins(first);
    await setUp(first, fresh);
    const forFresh = planned("Set to the new one", fresh.id);
    // Its folder is gone again by the time it takes the old one's place.
    const moved = join(repo.root, "elsewhere");
    renameSync(folder, moved);
    await first.ctx.integrations.fleet.check(fresh.id);
    await until(() => expect(integrations.machineProjects.state(fresh.id, project.id)).not.toBe("ready"));
    const offered = () => machinesOf(first).find((m) => m.id === fresh.id)!;
    expect(offered()).toMatchObject({
      name: "engine 2",
      replaces: { id: old.id, name: "engine" },
    });
    services.disconnects.disconnected(old.id);
    expect(offered().replaces?.refusal).toBeNull();
    const { instanceId } = fresh.runner.ctx;
    asOwner(() => integrations.fleet.replace(old.id, { id: fresh.id, instanceId }, "user"));

    expect(services.joinCodes.get(fresh.code).machine).toMatchObject({
      id: old.id,
      name: "engine",
    });
    for (const id of [waiting, begun, forFresh]) {
      expect(services.tasks.summary(id)).toMatchObject({
        runOn: old.id,
        gate: { needed: false },
      });
    }
    // An agent's next touch doesn't pass for a change of machine either.
    const agent = { kind: "client" as const, id: "agent", name: "laptop" };
    asRequester(agent, () => services.tasks.update(forFresh, { labels: ["ui"] }, "agent"));
    expect(services.tasks.summary(forFresh).gate?.needed).toBe(false);
    expect(await upgradeStatus(`${first.url}${FLEET_CONNECT_PATH}`, oldToken)).toBe(401);
    await until(() => expect(machinesOf(first)).toMatchObject([{ id: old.id, connection: "connected" }]));
    // What it had started still runs there, flagged for what the old install never pushed.
    expect(services.tasks.summary(begun)).toMatchObject({
      hold: { machineId: old.id },
    });
    expect(services.tasks.summary(begun).attentionRequest).not.toBeNull();

    // The board restarts before the project's folder is chosen there.
    await first.close();
    const second = await start({ ...config, port: first.port });
    expect(await connected(second)).toMatchObject({
      id: old.id,
      name: "engine",
      instanceId,
    });
    renameSync(moved, folder);
    await setUp(second, { runner: fresh.runner, id: old.id });
    await until(() => expect(second.ctx.services.tasks.summary(begun).hold?.machineId).toBe(old.id));
    expect(second.ctx.services.tasks.summary(begun)).toMatchObject({
      status: "in_progress",
      gate: { needed: false },
    });
    expect(() => fresh.runner.ctx.services.tasks.summary(begun)).toThrow("Task not found");
  });
});

describe("an address to connect to", { timeout: 30_000 }, () => {
  it("gets the credential over plain http on this machine and the tailnet only", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    connectTo(runner, board, (await credential(board)).token, "http://192.168.1.20:4317");
    await until(async () => expect((await statusOf(runner)).error).toContain("could be read on the way"));
  });

  it("is never followed elsewhere by a redirect", async () => {
    const board = await start({});
    const runner = await start({ role: "runner" });
    const seen: string[] = [];
    const elsewhere = await listening((req, res) => {
      seen.push(req.headers.authorization ?? "");
      res.end();
    });
    const redirecting = await listening((_req, res) => {
      res.writeHead(302, { location: `${elsewhere}${FLEET_CONNECT_PATH}` }).end();
    });
    connectTo(runner, board, (await credential(board)).token, redirecting);
    await until(async () => expect((await statusOf(runner)).error).toContain("answered 302"));
    expect(seen).toEqual([]);
  });
});

/** The status an upgrade is answered with: 101 when it became a connection. */
function upgradeStatus(url: string, token?: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      url.replace(/^http/, "ws"),
      token ? { headers: { authorization: `Bearer ${token}` } } : {},
    );
    ws.on("open", () => (ws.terminate(), resolve(101)));
    ws.on("unexpected-response", (request, response) => (request.destroy(), resolve(response.statusCode ?? 0)));
    ws.on("error", () => {});
  });
}

async function listening(handler?: RequestListener, prepare?: (server: Server) => void): Promise<string> {
  const server = createServer(handler);
  prepare?.(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => (server.close(() => resolve()), server.closeAllConnections())));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

/** A network between the machine and the board, which can drop what goes over it. */
/** Cortex behind a line the test can cut, at the line's address: the Host it answers to, as behind a proxy. */
async function behindLine() {
  const target = { port: 0 };
  const line = await tcpLine(target);
  const board = await start({ signIn: { ...TEST_SIGN_IN, origin: line.url } });
  target.port = board.port;
  return { board, line };
}

async function tcpLine(target: { port: number }) {
  const open = new Set<Socket>();
  const server = createTcpServer((from) => {
    const to = connect(target.port, "127.0.0.1");
    for (const socket of [from, to]) {
      open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => (open.delete(socket), from.destroy(), to.destroy()));
    }
    from.pipe(to).pipe(from);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => open.forEach((socket) => socket.destroy());
  cleanups.push(() => (cut(), server.close(), undefined));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut,
  };
}

/** A board's end of the connection, for what a real one never sends. */
async function fakeBoard() {
  const sockets = new WebSocketServer({ noServer: true });
  const url = await listening(undefined, (server) =>
    server.on("upgrade", (request, socket, head) =>
      sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request)),
    ),
  );
  cleanups.push(() => sockets.clients.forEach((ws) => ws.terminate()));
  return {
    url,
    identity: { instanceId: randomUUID(), name: "fake" },
    connection: async () => {
      const [ws, authorization] = await new Promise<[WebSocket, string | undefined]>((resolve) =>
        sockets.once("connection", (socket, request) => resolve([socket, request.headers.authorization])),
      );
      let id = 0;
      const heartbeats: MachineFrame[] = [];
      ws.on("message", (data) => {
        const head = decodeFrame(MachineFrame, bytesOf(data))?.head;
        if (head?.type === "heartbeat") heartbeats.push(head);
      });
      const send = (frame: BoardFrame) => ws.send(encodeFrame(frame));
      return {
        authorization,
        heartbeats,
        send,
        ask: (path: string, method: "GET" | "POST" = "GET") =>
          new Promise<Extract<MachineFrame, { type: "response" }>>((resolve) => {
            const mine = ++id;
            ws.on("message", (data) => {
              const head = decodeFrame(MachineFrame, bytesOf(data))?.head;
              if (head?.type === "response" && head.id === mine) resolve(head);
            });
            send({ type: "request", id: mine, method, path, headers: {} });
          }),
      };
    },
  };
}
