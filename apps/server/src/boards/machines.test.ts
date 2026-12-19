import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_SAIL_ENGINE, DEVICES_PATH, limitsOf, type AddDeviceResult, type Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import type { Config } from "../config.ts";
import { openDatabase } from "../db/database.ts";
import { createFleetRepo, type MachineRecord } from "../db/repos/fleet.ts";
import { createSql } from "../db/repos/sql.ts";
import { createConnectionFile } from "../integrations/fleet/connectionFile.ts";
import { CAPABILITIES } from "../http/routes/fleetApi.ts";
import { startServer, type RunningServer } from "../server.ts";
import { git } from "../test/gitRepo.ts";
import { withoutProcesses } from "../test/harness.ts";
import { LOCAL_SIGN_IN, serverConfig } from "../test/serverConfig.ts";
import { machineRoom } from "../sail/automations/startPlanned.ts";
import { dailyCapHold, machineAgentHold } from "../sail/limits.ts";
import { asOwner } from "../test/signIn.ts";
import { asRequester } from "../services/requester.ts";
import { SERVER_DB_FILE } from "./onDisk.ts";
import type { BoardHost } from "./host.ts";
import { askedBoard, type MachineBoard } from "./machines.ts";
import { openServerStore } from "./store.ts";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

// The machines of a server with several boards (ADR 0038): one list, one connection, a store for each board there.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };

/** `local` sign-in, as the Cortex on this computer has it: a page of its own needs no credential there (ADR 0041). */

/** A whole server: a runner, or else a Cortex on this computer. */
async function start(config: Partial<Config>): Promise<RunningServer> {
  const full = serverConfig({
    ...(config.role === "runner" ? {} : { signIn: LOCAL_SIGN_IN }),
    ...config,
  });
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      runnerHost: {
        outward: {
          fileCheckMs: 50,
          retryDelay: (failures) => (failures > 100 ? 60_000 : 100),
        },
      },
    }),
  );
  let closed = false;
  cleanups.push(async () => {
    if (!closed) await server.close();
    if (!config.homeDir) rmSync(full.homeDir, { recursive: true, force: true });
  });
  const close = server.close.bind(server);
  server.close = () => {
    closed = true;
    return close();
  };
  return server;
}

async function credential(board: RunningServer, name = "engine", at = ""): Promise<AddDeviceResult> {
  const res = await fetch(`${board.url}${at}${DEVICES_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: board.url },
    body: JSON.stringify({ kind: "runner", name }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as AddDeviceResult;
}

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });
const machinesOn = (ctx: AppContext): Machine[] => ctx.integrations.fleet.list().machines;
const boardCtx = (server: RunningServer, id: string): AppContext =>
  server.boards!.readable().find((b) => b.id === id)!.ctx;
/** The runner's store of a board, by the board's id; its own first store for null. */
const storeOf = (runner: RunningServer, boardId: string | null): AppContext =>
  runner.contexts().find((ctx) => (ctx.config.basePath ?? "") === (boardId ? `/b/${boardId}` : ""))!;

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

describe("what a machine asks", () => {
  // `ctx` is all it is read for: the board's instance id.
  const board = (id: string, instanceId: string) => ({ id, ctx: { instanceId } }) as unknown as MachineBoard;
  const [main, side] = [board("main", "i-main"), board("side", "i-side")];
  const idOf = (asked: ReturnType<typeof askedBoard>) => (asked === "archived" ? asked : asked?.id);

  it("goes to a board that runs, never to one archived while the server moves away", () => {
    const own = { boardId: null, knownAs: "i-side", own: null };
    expect(idOf(askedBoard([main, side], own))).toBe("side");
    // The board it first joined, archived: never another in its place, not even the one its credential was made on.
    expect(askedBoard([main, side], { ...own, knownAs: "i-gone", own: side })).toBe("archived");
    expect(idOf(askedBoard([main, side], { ...own, knownAs: null }))).toBe("main");
    expect(askedBoard([main], { ...own, boardId: "side" })).toBeNull();
    // Every board archived (a server move): nothing, where the connection itself still goes through one of them.
    expect(askedBoard([], { ...own, own: side })).toBeNull();
  });
});

describe("a machine of a server with several boards", { timeout: 30_000 }, () => {
  it("keeps a board whose store on a machine has a worktree with changes that aren't committed", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    const runnerHome = (runner.ctx.config as Config).homeDir;
    createConnectionFile(runnerHome).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    await until(() => expect(machinesOn(boardCtx(server, side))[0]?.connection).toBe("connected"));
    await until(() => expect(storeOf(runner, side)).toBeDefined());

    const repo = mkdtempSync(join(tmpdir(), "dirty-checkout-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "init");
    const worktree = join(runnerHome, "boards", side, "worktrees", "sessions", "repo", "wip");
    git(repo, "worktree", "add", "-q", "-b", "wip", worktree);
    writeFileSync(join(worktree, "wip.txt"), "uncommitted");

    await server.boards!.archive(side);
    await expect(server.boards!.delete(side, "Side")).rejects.toThrow(/kept its store of the board.*aren't committed/);
    expect(existsSync(join(worktree, "wip.txt"))).toBe(true);
    expect(server.boards!.list().map((b) => b.id)).toContain(side);

    rmSync(join(worktree, "wip.txt"));
    await server.boards!.delete(side, "Side");
    expect(server.boards!.list().map((b) => b.id)).not.toContain(side);
    expect(existsSync(join(runnerHome, "boards", side))).toBe(false);
  });

  it("works for every board over one connection, each with a store of its own there", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });

    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    // The same machine, by the same id, which the other board reaches over the same connection.
    await until(() =>
      expect(machinesOn(other)[0]).toMatchObject({
        id: machine.id,
        connection: "connected",
      }),
    );
    expect(server.boards!.readable().map((b) => b.ctx.services.fleet.list().length)).toEqual([1, 1]);

    const handOver = async (ctx: AppContext, title: string) => {
      const project = ctx.services.projects.create({ title: "Errands" });
      const task = asOwner(() => ctx.services.tasks.create({ projectId: project.id, title, plan }));
      await ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");
      return task;
    };
    const ours = await handOver(main, "For the home board");
    const theirs = await handOver(other, "For the side board");

    // Each runs there for its own board alone, and nothing of either is kept there (ADR 0042).
    expect(main.services.holds.get(ours.id)?.machineId).toBe(machine.id);
    expect(other.services.holds.get(theirs.id)?.machineId).toBe(machine.id);
    expect(main.services.holds.get(theirs.id)).toBeNull();
    // Both numbered the same way, which only the board each is of tells apart.
    expect(ours.number).toBe(theirs.number);
    const sides = await until(() => {
      const found = storeOf(runner, side);
      expect(found).toBeDefined();
      return found;
    });
    const first = storeOf(runner, null);
    for (const store of [first, sides]) {
      for (const task of [ours, theirs]) expect(() => store.services.tasks.summary(task.id)).toThrow("not found");
    }

    // What each store says reaches its own board, and no other.
    const say = (store: AppContext, title: string) =>
      store.services.notifications.notify({
        kind: "sail_failed",
        taskId: null,
        title,
        body: "",
        dedupeKey: title,
      });
    say(first, "Home board's run failed");
    say(sides, "Side board's run failed");
    const inbox = (ctx: AppContext) => ctx.services.notifications.list().items.map((n) => n.title);
    for (const ctx of [main, other]) await ctx.integrations.fleetSync.pump(machine.id);
    await until(() => expect(inbox(main)).toEqual(["Home board's run failed"]));
    await until(() => expect(inbox(other)).toEqual(["Side board's run failed"]));
  });

  it("is online on the Devices list of every board, an archived one too, by the one connection they share", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    const made = await credential(server);
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: made.token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const machine = await until(() => {
      const [found] = machinesOn(boardCtx(server, side));
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await server.boards!.archive(side);
    // Its own view of the machine stops with it; the server's connection doesn't.
    const listed = async (at: string) => {
      const res = await fetch(`${server.url}${at}${DEVICES_PATH}`, { headers: { origin: server.url } });
      expect(res.status).toBe(200);
      const { devices } = (await res.json()) as { devices: Array<{ id: string; machine: unknown }> };
      return devices.find((d) => d.id === made.device.id)?.machine;
    };
    for (const at of ["", `/b/${home}`, `/b/${side}`]) {
      expect(await listed(at)).toMatchObject({ id: machine.id, name: machine.name, online: true });
    }
    await runner.close();
    await until(async () => expect(await listed(`/b/${side}`)).toMatchObject({ online: false }));
  });

  it("is removed from every board when one removes it, which gives its tasks back there too", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(other);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Held there",
        plan,
      }),
    );
    await other.integrations.fleetSync.handOver(task.id, machine.id, "user");
    expect(other.services.holds.forMachine(machine.id)).toHaveLength(1);

    await main.integrations.fleet.remove(machine.id);
    expect(machinesOn(main)).toEqual([]);
    expect(machinesOn(other)).toEqual([]);
    expect(other.services.holds.forMachine(machine.id)).toEqual([]);
    expect(server.boards!.readable().every((b) => b.ctx.services.fleet.list().length === 0)).toBe(true);
  });

  it("takes a new install in a wiped machine's place on every board, each keeping there what the old one held for it", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const connect = async (name: string, board: AppContext, at: string) => {
      const runner = await start({ role: "runner" });
      createConnectionFile((runner.ctx.config as Config).homeDir).write({
        url: server.url,
        token: (await credential(server, name, at)).token,
        board: { instanceId: board.instanceId, name: "board" },
      });
      const machine = await until(() => {
        const found = machinesOn(main).find((m) => m.name === name);
        expect(found?.connection).toBe("connected");
        return found!;
      });
      return { runner, machine };
    };
    const old = await connect("engine", main, "");
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Held there",
        plan,
      }),
    );
    await other.integrations.fleetSync.handOver(task.id, old.machine.id, "user");
    await old.runner.close();
    // The new install joins with the side board, so knows the server by that one.
    const fresh = await connect("engine 2", other, `/b/${side}`);
    main.services.disconnects.disconnected(old.machine.id);
    const { instanceId } = main.services.fleet.get(fresh.machine.id);

    main.integrations.fleet.replace(old.machine.id, { id: fresh.machine.id, instanceId }, "user");
    // The side board has the old record, now of the new install, and what the old install held for it still runs there:
    // the new install has the machine's id, and nothing of the task was kept on the old one (ADR 0042).
    expect(other.services.fleet.list().map((m) => [m.id, m.instanceId])).toEqual([[old.machine.id, instanceId]]);
    expect(other.services.holds.forMachine(old.machine.id)).toMatchObject([{ taskId: task.id }]);
    expect(other.services.tasks.detail(task.id).events.map((e) => e.type)).toContain("machine_replaced");
    // It is called as the side board's, as it joined: the home board's calls name the home board's store.
    const list = new DatabaseSync(join((server.ctx.config as Config).homeDir, SERVER_DB_FILE), { readOnly: true });
    const row = list.prepare("SELECT known_as FROM machines WHERE id = ?").get(old.machine.id) as { known_as: string };
    list.close();
    expect(row.known_as).toBe(other.instanceId);
    await until(() =>
      expect(machinesOn(main)[0]).toMatchObject({
        id: old.machine.id,
        connection: "connected",
      }),
    );
  });

  it("takes no new work from a board it is switched off for, finishes what it holds for it, and is on for a new board", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(other);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    const project = other.services.projects.create({ title: "Errands" });
    const held = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Held there",
        plan,
      }),
    );
    await other.integrations.fleetSync.handOver(held.id, machine.id, "user");

    const off = other.integrations.fleet.setForBoard(machine.id, side, {
      on: false,
    });
    expect(off.worksHere).toBe(false);
    expect(off.boards).toEqual([
      { id: home, name: expect.any(String), on: true, limits: null },
      { id: side, name: "Side", on: false, limits: null },
    ]);
    // The home board's card says the same, and its own switch is still on.
    expect(machinesOn(boardCtx(server, home))[0]?.worksHere).toBe(true);
    expect(other.integrations.fleet.waitFor(machine.id, null)?.reason).toBe("not-for-board");
    const next = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Not for it",
        plan,
      }),
    );
    await expect(other.integrations.fleetSync.handOver(next.id, machine.id, "user")).rejects.toThrow(
      "doesn't work for this board",
    );
    // What it holds stays its own until it gives it back.
    expect(other.services.holds.get(held.id)?.machineId).toBe(machine.id);

    other.integrations.fleet.setForBoard(machine.id, side, { on: true });
    await other.integrations.fleetSync.handOver(next.id, machine.id, "user");
    expect(other.services.holds.get(next.id)?.machineId).toBe(machine.id);

    // A board made since works with it from the start.
    const third = (await server.boards!.create({ name: "Third", color: 5 }, home)).id;
    await until(() =>
      expect(machinesOn(boardCtx(server, third))[0]).toMatchObject({
        id: machine.id,
        worksHere: true,
      }),
    );
  });

  it("shares its session history or not for every board, and each board tells its store there", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await until(() => expect(machinesOn(other)[0]?.connection).toBe("connected"));
    expect(machine.shareSessions).toBe(true);

    expect(other.integrations.fleet.update(machine.id, { shareSessions: false }).shareSessions).toBe(false);
    // The machine's, so the home board says the same, kept in the server's list.
    expect(machinesOn(main)[0]?.shareSessions).toBe(false);
    expect((server.boards as BoardHost).store.machines.sharesSessions(machine.id)).toBe(false);
    // Each board sends it with its settings, and the store of each keeps it.
    for (const ctx of [main, other]) await ctx.integrations.remoteWork.syncSettings(machine.id);
    await until(() => {
      expect(storeOf(runner, null)?.services.workingCopies.sessionsShared()).toBe(false);
      expect(storeOf(runner, side)?.services.workingCopies.sessionsShared()).toBe(false);
    });

    main.integrations.fleet.update(machine.id, { shareSessions: true });
    expect(machinesOn(other)[0]?.shareSessions).toBe(true);
    await main.integrations.remoteWork.syncSettings(machine.id);
    await until(() => expect(storeOf(runner, null)?.services.workingCopies.sessionsShared()).toBe(true));
    // A machine that isn't on the server's list can't be switched: answering as if it were would leave it sharing.
    expect(() => server.ctx.server!.machines.setSharesSessions("not-listed", false)).toThrow(
      "isn't on the server's list of machines",
    );
  });

  it("goes by the machine alone again for the board that is left running, and keeps what was set for later", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    main.services.sail.updateEngine({ maxConcurrent: 3 });
    main.integrations.fleet.setForBoard(machine.id, home, { on: false });
    main.integrations.fleet.setForBoard(machine.id, home, {
      limits: { maxConcurrent: 1 },
    });
    expect(machinesOn(main)[0]?.worksHere).toBe(false);
    expect(main.services.sail.machineLimits(machine.id).here.maxConcurrent).toBe(1);

    // With the other board archived there is no switch or row of its own to show, so none holds it back.
    await server.boards!.archive(side);
    expect(machinesOn(main)[0]).toMatchObject({
      worksHere: true,
      boards: null,
    });
    expect(main.services.sail.machineLimits(machine.id).here.maxConcurrent).toBe(3);
    const project = main.services.projects.create({ title: "Errands" });
    const task = asOwner(() =>
      main.services.tasks.create({
        projectId: project.id,
        title: "For it again",
        plan,
      }),
    );
    await main.integrations.fleetSync.handOver(task.id, machine.id, "user");
    expect(main.services.holds.get(task.id)?.machineId).toBe(machine.id);

    // Back beside another board, what was set for this one is in force again.
    await server.boards!.restore(side);
    expect(machinesOn(main)[0]?.worksHere).toBe(false);
    expect(main.services.sail.machineLimits(machine.id).here.maxConcurrent).toBe(1);
  });

  it("takes its tasks back when their board is archived, and drops its store of a board that is deleted", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const spare = (await server.boards!.create({ name: "Spare", color: 4 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const machine = await until(() => {
      const [found] = machinesOn(boardCtx(server, side));
      expect(found?.connection).toBe("connected");
      return found!;
    });
    const handOver = async (boardId: string, title: string) => {
      const ctx = boardCtx(server, boardId);
      const project = ctx.services.projects.create({ title: "Errands" });
      const task = asOwner(() => ctx.services.tasks.create({ projectId: project.id, title, plan }));
      await ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");
      return task;
    };
    const held = await handOver(side, "Held there");
    const storeFolder = join((runner.ctx.config as Config).homeDir, "boards", side);
    // Opened once the board reaches it there, not by the hand-over, which sends nothing (ADR 0042).
    await until(() => expect(existsSync(storeFolder)).toBe(true));

    await server.boards!.archive(side);
    // Back on the board, and nothing of it left there.
    const archived = boardCtx(server, side);
    expect(archived.services.holds.get(held.id)).toBeNull();

    await server.boards!.delete(side, "Side");
    await until(() => expect(existsSync(storeFolder)).toBe(false));
    expect(runner.contexts().some((ctx) => ctx.config.basePath === `/b/${side}`)).toBe(false);

    // One whose machine can't be reached keeps its tasks, and says which machine has them.
    await handOver(spare, "Held while away");
    await runner.close();
    await until(() => expect(machinesOn(boardCtx(server, spare))[0]?.connection).not.toBe("connected"));
    await expect(server.boards!.archive(spare)).rejects.toThrow(`${machine.name} holds tasks of "Spare"`);
  });

  it("goes on routing its agents' calls to the other boards once the board it first joined is archived", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const other = boardCtx(server, side);
    await until(() => expect(machinesOn(other)[0]?.connection).toBe("connected"));
    await until(() => expect(storeOf(runner, side)).toBeDefined());
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() => other.services.tasks.create({ projectId: project.id, title: "Side task", plan }));
    const tool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${runner.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
      });
      return JSON.stringify(await res.json());
    };
    await server.boards!.archive(home);
    for (const ref of [task.id, `#${task.number}`]) {
      const got = await tool("get_task", { task: ref });
      expect(got).not.toContain("CONFLICT");
      expect(got).toContain("Side task");
    }
    // A call that names nothing is the first store's, whose board is archived: refused, never filed on another board.
    const unnamed = await tool("add_to_backlog", { title: "Meant for the first board", general: true });
    expect(unnamed).toContain("isError");
    expect(other.services.tasks.summaries({}).map((t) => t.title)).toEqual(["Side task"]);
  });

  it("goes on routing task numbers to the boards that run once another board is archived", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    await until(() => expect(machinesOn(boardCtx(server, side))[0]?.connection).toBe("connected"));
    await until(() => expect(storeOf(runner, side)).toBeDefined());
    const project = main.services.projects.create({ title: "Errands" });
    const task = asOwner(() => main.services.tasks.create({ projectId: project.id, title: "Home task", plan }));
    await server.boards!.archive(side);
    // The machine keeps its store of the archived board, which has no tasks to find: the number is the home board's.
    expect(storeOf(runner, side)).toBeDefined();
    const res = await fetch(`${runner.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "get_task", arguments: { task: `#${task.number}` } },
      }),
    });
    const got = JSON.stringify(await res.json());
    expect(got).not.toContain("CONFLICT");
    expect(got).toContain("Home task");
  });

  it("works for the board it was paired with only while it runs a version from before stores, and says so elsewhere", async () => {
    // A runner from before ADR 0038 doesn't say `boards`.
    const at = CAPABILITIES.indexOf("boards");
    CAPABILITIES.splice(at, 1);
    cleanups.push(() => void CAPABILITIES.splice(at, 0, "boards"));
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await until(() =>
      expect(machinesOn(other)[0]).toMatchObject({
        connection: "needs-update",
        error: expect.stringContaining("works for one board only"),
      }),
    );
    expect(other.integrations.fleet.waitFor(machine.id, null)?.reason).toBe("update");
    expect(other.integrations.fleet.can(machine.id, "sail")).toBe(false);
    const project = other.services.projects.create({ title: "Errands" });
    const task = asOwner(() =>
      other.services.tasks.create({
        projectId: project.id,
        title: "Not for it yet",
        plan,
      }),
    );
    await expect(other.integrations.fleetSync.handOver(task.id, machine.id, "user")).rejects.toThrow("Update it");
    // Nothing of the other board reached it.
    expect(runner.contexts()).toHaveLength(1);
  });

  it("goes on for the other boards while one can't be opened", async () => {
    const config = serverConfig();
    cleanups.push(() => rmSync(config.homeDir, { recursive: true, force: true }));
    let server = await start({
      homeDir: config.homeDir,
      dbPath: config.dbPath,
    });
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    await server.close();
    writeFileSync(join(config.homeDir, "boards", side, "data.sqlite"), "not a database");

    server = await start({ homeDir: config.homeDir, dbPath: config.dbPath });
    expect(server.boards!.list().find((b) => b.id === side)?.state).toBe("failed");
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    await until(() => expect(machinesOn(boardCtx(server, home))[0]?.connection).toBe("connected"));
    expect(server.ctx.server!.machines.boardsOf(machinesOn(boardCtx(server, home))[0]!.id)).toBeNull();
  });

  it("puts every board's machines on the server's list at the upgrade, each still known by the board it was paired with", async () => {
    const config = serverConfig();
    cleanups.push(() => rmSync(config.homeDir, { recursive: true, force: true }));
    let server = await start({
      homeDir: config.homeDir,
      dbPath: config.dbPath,
    });
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const homeId = server.ctx.instanceId;
    const sideId = boardCtx(server, side).instanceId;
    await server.close();

    // As a version before this left them: each board with a machine of its own, both called engine with prefix E, and
    // the side board's token in its own folder.
    const row = (instanceId: string): MachineRecord => ({
      id: randomUUID(),
      instanceId,
      name: "engine",
      prefix: "E",
      prefixFixed: true,
      routes: [{ kind: "socket" as const, deviceId: "device-1" }],
      version: null,
      protocolVersion: null,
      platform: null,
      logins: null,
      lastSeenAt: null,
      disconnectedAt: null,
      note: null,
      timeZone: null,
      replacedAt: null,
      createdAt: new Date().toISOString(),
    });
    const ours = row(randomUUID());
    const theirs = row(randomUUID());
    const sideDb = join(config.homeDir, "boards", side, "data.sqlite");
    for (const [path, machine] of [
      [config.dbPath, ours],
      [sideDb, theirs],
    ] as const) {
      const db = openDatabase(path);
      createFleetRepo(createSql(db)).insert(machine);
      db.close();
    }
    // The side board gave its machine limits of its own.
    const sideLimits = { ...limitsOf(DEFAULT_SAIL_ENGINE), maxConcurrent: 4 };
    const sideDbOpen = openDatabase(sideDb);
    createFleetRepo(createSql(sideDbOpen)).setSailLimits(theirs.id, sideLimits);
    sideDbOpen.close();
    const list = openServerStore(join(config.homeDir, SERVER_DB_FILE));
    list.settings.delete("machinesTakenIn");
    list.close();

    server = await start({ homeDir: config.homeDir, dbPath: config.dbPath });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const listed = (ctx: AppContext) =>
      ctx.services.fleet
        .list()
        .map((m) => ({ id: m.id, name: m.name, prefix: m.prefix }))
        .toSorted((a, b) => a.id.localeCompare(b.id));
    // Both on both boards, by the same ids. Two machines can't share a name; each board keeps its own prefix.
    expect(listed(main).map((m) => m.id)).toEqual(listed(other).map((m) => m.id));
    expect(
      listed(main)
        .map((m) => m.name)
        .toSorted(),
    ).toEqual(["engine", "engine 2"]);
    expect(main.services.fleet.get(ours.id).prefix).toBe("E");
    expect(other.services.fleet.get(theirs.id).prefix).toBe("E");
    expect(main.services.fleet.get(theirs.id).prefix).not.toBe("E");
    expect(other.services.fleet.get(ours.id).prefix).not.toBe("E");
    // Each still knows the server by the board it was paired with, which reaches it as before; the other under its id.
    const { machines } = main.server!;
    expect(
      machines.identityFor(theirs.instanceId, {
        instanceId: homeId,
        name: "x",
      }).instanceId,
    ).toBe(sideId);
    expect(machines.addressOn(ours.instanceId, { id: home, instanceId: homeId })).toBe("");
    expect(machines.addressOn(ours.instanceId, { id: side, instanceId: sideId })).toBe(`/b/${side}`);
    expect(machines.addressOn(theirs.instanceId, { id: side, instanceId: sideId })).toBe("");
    // And the limits it set are the machine's, for every board.
    expect(main.services.sail.machineLimits(theirs.id)).toMatchObject({
      limits: sideLimits,
      own: true,
      shared: true,
    });
    expect(main.services.sail.machineLimits(ours.id).own).toBe(false);

    // What a board set for itself stays over a restart, as do the machine's.
    other.integrations.fleet.setForBoard(theirs.id, side, {
      limits: { maxConcurrent: 2 },
    });
    await server.close();
    server = await start({ homeDir: config.homeDir, dbPath: config.dbPath });
    expect(boardCtx(server, side).services.sail.machineLimits(theirs.id)).toMatchObject({
      limits: sideLimits,
      here: { maxConcurrent: 2 },
    });
    expect(boardCtx(server, home).services.sail.machineLimits(theirs.id).here.maxConcurrent).toBe(4);
  });

  it("has one set of limits for every board, under which each board can ask for less for itself", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(other);
      expect(found?.connection).toBe("connected");
      return found!;
    });

    // Until it has its own, the default board's.
    main.services.sail.updateEngine({ maxConcurrent: 2 });
    expect(other.services.sail.machineLimits(machine.id)).toMatchObject({
      own: false,
      limits: { maxConcurrent: 2 },
    });

    // Set on one board, they are the machine's on every board.
    main.services.sail.setMachineLimits(machine.id, {
      maxConcurrent: 3,
      dailyRunCap: 20,
    });
    expect(other.services.sail.machineLimits(machine.id)).toMatchObject({
      own: true,
      limits: { maxConcurrent: 3, dailyRunCap: 20 },
      here: { maxConcurrent: 3, dailyRunCap: 20 },
    });

    // The side board asks for less, and more than the machine has gets it no more.
    const evenings = { enabled: true, start: "20:00", end: "08:00" };
    other.integrations.fleet.setForBoard(machine.id, side, {
      limits: { maxConcurrent: 1, dailyRunCap: 50, quietHours: evenings },
    });
    expect(other.services.sail.machineLimits(machine.id).here).toEqual({
      maxConcurrent: 1,
      dailyRunCap: 20,
      dailySpendCapUsd: null,
      quietHours: evenings,
    });
    expect(main.services.sail.machineLimits(machine.id).here.maxConcurrent).toBe(3);
    expect(machinesOn(main)[0]!.boards?.find((b) => b.id === side)?.limits).toMatchObject({ maxConcurrent: 1 });

    // The machine is told both: what the board's runs go by, and the machine's for all of them.
    const config = other.services.sail.machineConfig(machine.id);
    expect(config.engine).toMatchObject({
      maxConcurrent: 1,
      quietHours: evenings,
    });
    expect(config.machineTotals).toMatchObject({
      maxConcurrent: 3,
      dailyRunCap: 20,
    });

    other.integrations.fleet.setForBoard(machine.id, side, { limits: null });
    expect(other.services.sail.machineLimits(machine.id).here.maxConcurrent).toBe(3);
  });

  it("fills its limit for all boards with any board's work, and a board that wants more waits its turn", async () => {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: (await credential(server)).token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home).services;
    const other = boardCtx(server, side).services;
    const machine = await until(() => {
      const [found] = machinesOn(boardCtx(server, side));
      expect(found?.connection).toBe("connected");
      return found!;
    });
    main.sail.setMachineLimits(machine.id, {
      maxConcurrent: 2,
      dailyRunCap: 3,
    });
    const at = new Date();

    // What the machine's own Sail runs for a board, as the board read it from the machine's log.
    const runOn = (services: typeof main, key: string) => {
      const task = services.tasks.create({
        projectId: services.projects.general().id,
        title: key,
      });
      const run = services.sail.record({
        automation: "review_prs",
        candidate: { dedupeKey: key, summary: "review", taskId: task.id },
        dryRun: false,
      })!;
      services.sail.keepFromMachine(
        {
          ...run,
          id: randomUUID(),
          status: "running",
          startedAt: at.toISOString(),
        },
        { id: machine.id, name: machine.name },
      );
      services.sail.finish(run.id, {
        status: "skipped",
        summary: "on the machine",
      });
    };

    expect(machineRoom(other, machine.id, at)).toBe(2);
    runOn(main, "one");
    expect(other.sail.machineShareOn(machine.id, at)).toMatchObject({
      active: 1,
      started: 1,
    });
    expect(machineRoom(other, machine.id, at)).toBe(1);
    expect(machineAgentHold(other, machine.id, at)).toBeNull();
    runOn(main, "two");
    // The main board's two fill it, though the side board has none there.
    expect(machineRoom(other, machine.id, at)).toBe(0);
    expect(machineAgentHold(other, machine.id, at)).toBe("concurrency");

    // A board's own lower limit holds it back first.
    other.sail.setMachineLimits(machine.id, { maxConcurrent: 4 });
    boardCtx(server, side).integrations.fleet.setForBoard(machine.id, side, {
      limits: { maxConcurrent: 1 },
    });
    expect(machineRoom(other, machine.id, at)).toBe(1);
    runOn(other, "three");
    expect(machineRoom(other, machine.id, at)).toBe(0);
    // The machine still has room for the main board, under its total of four.
    expect(machineRoom(main, machine.id, at)).toBe(1);
    // The day's runs count across both boards: three started, the machine's cap, though the main board started two.
    expect(machineAgentHold(main, machine.id, at)).toBe("daily run cap");
    // As Orchestrate's own check of the caps finds, which a full slot doesn't hide.
    expect(dailyCapHold(main, main.sail.machineLimits(machine.id).here, at, machine.id)).toBe("daily run cap");
  });
});

describe("a machine's trust lowered on a server with several boards (M40)", { timeout: 30_000 }, () => {
  /** Two boards, Main and Side, each with an unstarted task a machine at Full approved by making it. */
  async function twoBoards() {
    const server = await start({});
    const home = server.boards!.defaultId();
    const side = (await server.boards!.create({ name: "Side", color: 3 }, home)).id;
    const runner = await start({ role: "runner" });
    const added = await credential(server);
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: server.url,
      token: added.token,
      board: { instanceId: server.ctx.instanceId, name: "board" },
    });
    const main = boardCtx(server, home);
    const other = boardCtx(server, side);
    const machine = await until(() => {
      const [found] = machinesOn(main);
      expect(found?.connection).toBe("connected");
      return found!;
    });
    await until(() => expect(machinesOn(other)[0]).toMatchObject({ id: machine.id, connection: "connected" }));

    const put = (trust: string) =>
      fetch(`${server.url}/b/${side}/api/fleet/${machine.id}/trust`, {
        method: "PUT",
        headers: { origin: server.url, "content-type": "application/json" },
        body: JSON.stringify({ trust }),
      });
    expect((await put("full")).status).toBe(200);
    const make = ({ services }: AppContext, title: string) => {
      const project = services.projects.create({ title });
      return asRequester(services.machineTrust.requester(services.fleet.get(machine.id)), () =>
        services.tasks.create({ title, projectId: project.id, plan }),
      );
    };
    const a = make(main, "A");
    const b = make(other, "B");
    expect(a.gate?.approval?.how).toBe("trusted");
    const approved = (ctx: AppContext, id: string) => {
      try {
        ctx.services.approvals.assertApproved(id);
        return true;
      } catch {
        return false;
      }
    };
    return { server, home, side, main, other, put, make, a, b, approved, deviceId: added.device.id };
  }

  it("is withdrawn on every board, an archived one once it is restored, and setting it again sweeps again", async () => {
    const { server, home, other, put, a, b, approved } = await twoBoards();
    await server.boards!.archive(home);
    expect((await put("ask")).status).toBe(200);
    expect(approved(other, b.id)).toBe(false);
    expect((await put("ask")).status).toBe(200);
    await server.boards!.restore(home);
    expect(approved(boardCtx(server, home), a.id)).toBe(false);
  });

  it("stays withdrawn on an archived board when the owner raises the level again before restoring it", async () => {
    const { server, home, put, a } = await twoBoards();
    await server.boards!.archive(home);
    expect((await put("ask")).status).toBe(200);
    expect((await put("full")).status).toBe(200);
    await server.boards!.restore(home);
    // ADR 0046: a lower level cancels the approval; raising it again approves nothing after the fact.
    expect(() => boardCtx(server, home).services.approvals.assertApproved(a.id)).toThrow(/approv/i);
  });

  it("stays withdrawn on a task restored from the Trash, after a lowering or a revoke (R4)", async () => {
    const { server, main, put, make, a, approved, deviceId } = await twoBoards();
    const c = make(main, "C");
    const actor = "user";
    main.services.tasks.delete([a.id], {}, actor);
    expect((await put("ask")).status).toBe(200);
    expect((await put("full")).status).toBe(200);
    main.services.tasks.restore([a.id], actor);
    expect(approved(main, a.id)).toBe(false);

    main.services.tasks.delete([c.id], {}, actor);
    const res = await fetch(`${server.url}${DEVICES_PATH}/${deviceId}`, {
      method: "DELETE",
      headers: { origin: server.url },
    });
    expect(res.status).toBe(204);
    main.services.tasks.restore([c.id], actor);
    expect(approved(main, c.id)).toBe(false);
  });

  it.each(["lowered", "revoked"] as const)(
    "stays withdrawn on a task or a board restored from a backup, after it was %s (R1)",
    async (change) => {
      const { server, main, put, make, approved, deviceId } = await twoBoards();
      const task = make(main, "Kept");
      const owners = asOwner(() => main.services.tasks.create({ title: "Mine", projectId: task.projectId, plan }));
      const dump = main.services.backup.dump();
      const revoke = () =>
        fetch(`${server.url}${DEVICES_PATH}/${deviceId}`, { method: "DELETE", headers: { origin: server.url } });
      const statuses =
        change === "lowered" ? [(await put("ask")).status, (await put("full")).status] : [(await revoke()).status];
      expect(statuses).toEqual(change === "lowered" ? [200, 200] : [204]);
      expect(approved(main, task.id)).toBe(false);

      // No sweep, nor a restart, in between: the restore checks it itself.
      asOwner(() => main.services.backup.restoreTask(dump, task.number, { force: true, actor: "user" }));
      expect(approved(main, task.id)).toBe(false);
      asOwner(() => main.services.backup.restoreBoard(dump, { attachmentsFrom: null }));
      expect(approved(main, task.id)).toBe(false);
      // The owner's own approval is no machine's trust, and stays.
      expect(approved(main, owners.id)).toBe(true);
    },
  );

  it("orders lowerings and approvals as they happened, not by the clock: a tie, and a clock set back (R5)", async () => {
    const { server, home, main, put, make, a, approved } = await twoBoards();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The clock stands still: a lowering, a raise and a new approval in the same millisecond.
      expect((await put("ask")).status).toBe(200);
      expect((await put("full")).status).toBe(200);
      const fresh = make(main, "Fresh");
      expect((await put("full")).status).toBe(200);
      expect(approved(main, fresh.id)).toBe(true);
      expect(approved(main, a.id)).toBe(false);

      // An approval, then the clock goes back a minute before the level is lowered and raised again.
      const later = make(main, "Later");
      await server.boards!.archive(home);
      vi.setSystemTime(Date.now() - 60_000);
      expect((await put("ask")).status).toBe(200);
      expect((await put("full")).status).toBe(200);
      await server.boards!.restore(home);
      expect(approved(boardCtx(server, home), later.id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is withdrawn on every board when its credential is revoked with an archived board first", async () => {
    const { server, home, other, b, a, approved, deviceId } = await twoBoards();
    await server.boards!.archive(home);
    const res = await fetch(`${server.url}${DEVICES_PATH}/${deviceId}`, {
      method: "DELETE",
      headers: { origin: server.url },
    });
    expect(res.status).toBe(204);
    expect(approved(other, b.id)).toBe(false);
    await server.boards!.restore(home);
    expect(approved(boardCtx(server, home), a.id)).toBe(false);
  });
});
