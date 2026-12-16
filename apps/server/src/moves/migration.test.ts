import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARDS_PATH,
  FLEET_JOIN_SERVER_PATH,
  LOCAL_MIGRATION_PATH,
  type MigrationPreview,
  type MigrationView,
  type StartedMigration,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { createConnectionFile } from "../integrations/fleet/connectionFile.ts";
import { startServer } from "../server.ts";
import { stopServers, type BoardsServer } from "../test/boards.ts";
import { git } from "../test/gitRepo.ts";
import { withoutProcesses } from "../test/harness.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { allow, computer, cortex, fill, ownerBrowser, PNG, seed, type MovingContext } from "../test/moves.ts";

// Migrating every board of a computer's server into Cortex in one go (#399), with both servers running for real and
// the owner's browser in between.

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

const AT = "2026-11-01T10:00:00.000Z";

async function current(home: BoardsServer): Promise<MigrationView> {
  return (await home.json<{ migration: MigrationView }>(`${LOCAL_MIGRATION_PATH}/current`)).migration;
}

async function migrate(home: BoardsServer, cloud: BoardsServer) {
  const started = await home.json<StartedMigration>(LOCAL_MIGRATION_PATH, {
    method: "POST",
    json: { cortexUrl: cloud.server.url },
  });
  expect(started.migration.stage).toBe("allowing");
  const browser = await ownerBrowser(cloud);
  // The owner is asked about every board at once, each named.
  const question = await (await browser.request(started.allowUrl)).text();
  const names = home.host
    .list()
    .filter((b) => b.state === "open")
    .map((b) => `“${b.name}”`);
  expect(question).toContain(names.length === 1 ? "Move the board of" : `Move all ${names.length} boards of`);
  expect(question).toContain(`${names.join(", ")} move${names.length === 1 ? "s" : ""} here with all`);
  const { landed } = await allow(browser, started.allowUrl);
  expect(landed.status).toBe(200);
  await home.host.moves.migration!.idle();
  return current(home);
}

/** The boards Cortex has besides its own first one, by name. */
function arrived(cloud: BoardsServer): Map<string, { id: string; ctx: MovingContext }> {
  const boards = cloud.host.list().filter((b) => b.id !== cloud.host.defaultId());
  return new Map(boards.map((b) => [b.name, { id: b.id, ctx: cloud.host.moving.contextOf(b.id)! }]));
}

const count = (ctx: MovingContext, table: string): number =>
  (ctx.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

/** History a board keeps beside its tasks, which a move leaves behind and a migration carries. */
function history(ctx: MovingContext, taskId: string, projectId: string) {
  ctx.db
    .prepare(
      `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, created_at, updated_at)
       VALUES (?, 'start-planned', ?, ?, ?, 'succeeded', 'started it', ?, ?)`,
    )
    .run(randomUUID(), taskId, projectId, `start:${taskId}`, AT, AT);
  ctx.db
    .prepare(
      `INSERT INTO notifications (id, kind, task_id, title, body, dedupe_key, created_at)
       VALUES (?, 'review', ?, 'Ready for review', 'It is', ?, ?)`,
    )
    .run(randomUUID(), taskId, `review:${taskId}`, AT);
  ctx.db
    .prepare("UPDATE tasks SET approval_json = ? WHERE id = ?")
    .run(
      JSON.stringify({ how: "spoken", by: null, at: AT, content: null, place: null, drifted: false, begun: false }),
      taskId,
    );
}

/** Where the tests' Cortex says machines reach it; it really answers on this computer only. */
const TAILNET_CORTEX = "http://100.64.0.9:4319";

/** The computer's calls to Cortex, with Cortex's commit saying `machineUrl` is where machines reach it. */
const facing =
  (machineUrl: string | null, machineListens = true): typeof fetch =>
  async (input, init) => {
    const res = await fetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!res.ok || !url.endsWith("/commit")) return res;
    return Response.json({ ...((await res.json()) as object), machineUrl, machineListens });
  };

/**
 * Two machines on the computer's board, engine connected and answering and laptop not. The board is opened again as it
 * is archived, so each context the migration reaches it by is given the same fleet.
 */
function withMachines(home: BoardsServer) {
  const ctx = home.host.moving.contextOf(home.host.defaultId())!;
  const engine = ctx.services.fleet.add({
    instanceId: "i-engine",
    name: "engine",
    routes: [{ kind: "direct", url: "http://100.64.0.1:4318" }],
  });
  const laptop = ctx.services.fleet.add({
    instanceId: "i-laptop",
    name: "laptop",
    routes: [{ kind: "direct", url: "http://100.64.0.2:4318" }],
  });
  const told: unknown[] = [];
  let reachable = new Set([engine.id]);
  const patched = new WeakSet<object>();
  const patch = (board: MovingContext): MovingContext => {
    const fleet = board.integrations.fleet;
    if (patched.has(fleet)) return board;
    patched.add(fleet);
    const listed = fleet.list.bind(fleet);
    vi.spyOn(fleet, "list").mockImplementation(() => {
      const list = listed();
      return {
        ...list,
        machines: list.machines.map((m) => ({ ...m, connection: reachable.has(m.id) ? "connected" : m.connection })),
      };
    });
    vi.spyOn(fleet, "request").mockImplementation(async (machineId, path, init) => {
      if (!reachable.has(machineId) || path !== FLEET_JOIN_SERVER_PATH) throw new Error("not connected");
      told.push(JSON.parse(init?.body as string));
      return Response.json({ already: false });
    });
    return board;
  };
  const contextOf = home.host.moving.contextOf.bind(home.host.moving);
  vi.spyOn(home.host.moving, "contextOf").mockImplementation((id) => {
    const board = contextOf(id);
    return board ? patch(board) : board;
  });
  const contexts = home.host.contexts.bind(home.host);
  vi.spyOn(home.host, "contexts").mockImplementation(() => contexts().map(patch));
  return {
    engine,
    laptop,
    told,
    reach: (...ids: string[]) => {
      reachable = new Set(ids);
    },
  };
}

describe("migrating a computer's boards into Cortex", () => {
  it("moves every board with its history, renumbers machine numbers and combines projects of one repository", async () => {
    const [home, cloud] = await Promise.all([computer({ moveRunners: () => ["runner-of-home"] }), cortex()]);
    const machine = cloud.server.ctx.services.fleet.add({
      instanceId: "runner-of-home",
      name: "home",
      routes: [{ kind: "socket", deviceId: "home" }],
    });
    const { project, task, image, folder } = await seed(home);
    const first = home.host.moving.contextOf(home.host.defaultId())!;
    fill(first, project.id, task.id);
    history(first, task.id, project.id);
    // A task a machine numbered while it held it: #E7.
    const engine = first.services.tasks.create({ projectId: project.id, title: "From the engine" });
    first.db.prepare("UPDATE tasks SET number_prefix = 'E', number = 7 WHERE id = ?").run(engine.id);

    const side = await home.add("Side");
    const second = home.host.moving.contextOf(side.id)!;
    const one = second.services.projects.create({
      title: "One",
      workspaceRoot: mkdtempSync(join(tmpdir(), "one-")),
      repository: "github.com/acme/x",
    });
    const two = second.services.projects.create({
      title: "Two",
      workspaceRoot: mkdtempSync(join(tmpdir(), "two-")),
      repository: "github.com/acme/x",
    });
    const inOne = second.services.tasks.create({ projectId: one.id, title: "In one" });
    second.services.tasks.create({ projectId: one.id, title: "Also in one" });
    const inTwo = second.services.tasks.create({ projectId: two.id, title: "In two" });

    const { name } = (await home.list())[0]!;
    const preview = await home.json<MigrationPreview>(`${LOCAL_MIGRATION_PATH}/preview`);
    expect(preview.boards.map((b) => b.board.name)).toEqual([name, "Side"]);
    expect(preview.boards[0]!.counts).toMatchObject({ machineNumbered: 1, sailRuns: 1, notifications: 1 });
    expect(preview.boards[0]!.refusals).toEqual([]);
    const fates = preview.boards[1]!.projects.filter((p) => p.repository === "github.com/acme/x");
    // The one with more tasks stays; the other goes into it.
    expect(fates.map((p) => [p.title, p.fate, p.into?.title ?? null])).toEqual([
      ["One", "repository", null],
      ["Two", "combined", "One"],
    ]);

    const migration = await migrate(home, cloud);
    expect(migration.error).toBeNull();
    expect(migration.stage).toBe("done");
    expect(migration.boards.map((b) => [b.kind, b.stage, b.old])).toEqual([
      ["migration", "done", "archived"],
      ["migration", "done", "archived"],
    ]);
    // Both boards here are off, saying where they went.
    expect((await home.list()).map((b) => [b.state, b.moved?.state])).toEqual([
      ["archived", "moved"],
      ["archived", "moved"],
    ]);

    const boards = arrived(cloud);
    expect([...boards.keys()]).toEqual([`${name} 2`, "Side"]);
    const { id: mainId, ctx: main } = boards.get(`${name} 2`)!;
    // History a move leaves behind came along, and the approval is the one the owner gave, not the move's.
    expect(count(main, "sail_runs")).toBe(1);
    expect(count(main, "notifications")).toBe(1);
    expect(count(main, "session_usage")).toBe(1);
    expect(main.services.tasks.detail(task.id).gate?.approval?.how).toBe("spoken");
    const file = join(cloud.host.moving.attachmentsDirOf(mainId), task.id, `${image.id}.png`);
    expect(readFileSync(file).equals(PNG)).toBe(true);
    expect(main.services.templates.list().map((t) => t.name)).toContain("Weekly review");

    // #E7 has a number of the board now, and its old number still finds it.
    const renumbered = main.services.tasks.detail(engine.id);
    expect(renumbered.numberPrefix).toBe("");
    const { highest } = main.db
      .prepare("SELECT max(number) AS highest FROM tasks WHERE number_prefix = '' AND id != ?")
      .get(engine.id) as { highest: number };
    // Past every number the board gave, trashed tasks' too, as numbers are never used twice.
    expect(renumbered.number).toBeGreaterThan(highest);
    expect(renumbered.movedFrom).toMatchObject({ numberPrefix: "E", number: 7, sameBoard: true });
    expect(main.services.tasks.resolveId("#E7")).toBe(engine.id);
    expect(main.services.tasks.resolveId("E7")).toBe(engine.id);
    // A new task takes the number after it.
    const next = main.services.tasks.create({ projectId: project.id, title: "After" });
    expect(next.number).toBe(renumbered.number + 1);

    // The folder became this computer's checkout of the repository on its machine, which isn't connected here.
    const cortexMove = cloud.host.store.moves.all("cortex").find((m) => m.newBoardId === mainId)!;
    expect(cortexMove.data.checkouts).toEqual([expect.stringContaining(folder)]);
    expect(machine.id).toBeTruthy();
    // Its key asks for machines' join codes that day only.
    const cortexMoves = cloud.host.moves.cortex!;
    expect(cortexMoves.joinCode(cortexMove).code).toBeTruthy();
    const dayAfter = {
      ...cortexMove,
      data: { ...cortexMove.data, pointUntil: new Date(Date.now() - 1).toISOString() },
    };
    expect(() => cortexMoves.joinCode(dayAfter)).toThrow(/day to point machines is over/);
    // And the owner is told, with the board it is for, to choose it there.
    expect(migration.boards.find((b) => b.boardName === "Main")?.checkouts).toEqual([expect.stringContaining(folder)]);

    // Two projects of one repository are one now, with every task.
    const other = boards.get("Side")!.ctx;
    const xs = other.services.projects.list().filter((p) => p.repository === "github.com/acme/x");
    expect(xs.map((p) => p.id)).toEqual([one.id]);
    expect(other.services.tasks.summary(inTwo.id).projectId).toBe(one.id);
    expect(other.services.tasks.summary(inOne.id).projectId).toBe(one.id);
    const numbers = (other.db.prepare("SELECT number FROM tasks").all() as Array<{ number: number }>).map(
      (t) => t.number,
    );
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("re-points a connected machine at Cortex's address for machines, and gives the command for one that isn't", async () => {
    const [home, cloud] = await Promise.all([computer({ moveFetch: facing(TAILNET_CORTEX) }), cortex()]);
    await seed(home);
    const later = await home.add("Later");
    expect((await home.request(`${BOARDS_PATH}/${later.id}/archive`, { method: "POST" })).status).toBe(200);
    const machines = withMachines(home);

    const preview = await home.json<MigrationPreview>(`${LOCAL_MIGRATION_PATH}/preview`);
    expect(preview.machines.map((m) => [m.name, m.reach])).toEqual([
      ["engine", "connected"],
      ["laptop", "unreachable"],
    ]);
    const migration = await migrate(home, cloud);
    expect(migration.stage).toBe("done");
    expect(migration.machines.map((m) => [m.name, m.state, m.command])).toEqual([
      ["engine", "joined", null],
      ["laptop", "unreached", expect.stringContaining(`connect ${TAILNET_CORTEX} <code>`)],
    ]);
    // The engine was given the address Cortex gives machines, not the one this computer reaches it at, and a join code
    // of the board that moved there.
    expect(machines.told).toEqual([{ url: TAILNET_CORTEX, code: expect.any(String) }]);

    // The owner connects the laptop later and asks again: only it is tried, and the engine stays joined.
    machines.told.length = 0;
    machines.reach(machines.engine.id, machines.laptop.id);
    const again = await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/machines`, { method: "POST" });
    expect(again.machines.map((m) => [m.name, m.state])).toEqual([
      ["engine", "joined"],
      ["laptop", "joined"],
    ]);
    expect(machines.told).toEqual([{ url: TAILNET_CORTEX, code: expect.any(String) }]);

    // A board turned back on comes in a migration of its own, which leaves the machines already on Cortex as they are.
    machines.told.length = 0;
    machines.reach();
    expect((await home.request(`${BOARDS_PATH}/${later.id}/restore`, { method: "POST" })).status).toBe(200);
    const second = await migrate(home, cloud);
    expect(second.machines.map((m) => [m.name, m.state])).toEqual([
      ["engine", "joined"],
      ["laptop", "joined"],
    ]);
    expect(machines.told).toEqual([]);
  });

  it("points this computer's runner at Cortex over its connection, and Cortex then sets its folders", async () => {
    const runner = await startServer(
      serverConfig({ role: "runner" }),
      withoutProcesses({
        log: { warn: () => {}, info: () => {} },
        runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } },
      }),
    );
    const runnerHome = (runner.ctx.config as Config).homeDir;
    try {
      // What the owner's screen says while Cortex sets the folders.
      const whileSetting: Array<string | undefined> = [];
      let watched: BoardsServer | null = null;
      const moveFetch: typeof fetch = (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/checkouts")) whileSetting.push(watched?.host.moves.migration!.current()?.stage);
        return fetch(input, init);
      };
      const [home, cloud] = await Promise.all([
        computer({ moveRunners: () => [runner.ctx.instanceId], moveFetch }),
        cortex(),
      ]);
      watched = home;
      const { folder } = await seed(home);
      git(folder, "init", "-q");
      git(folder, "remote", "add", "origin", "https://github.com/acme/app.git");
      const scripts = mkdtempSync(join(tmpdir(), "scripts-"));
      home.server.ctx.services.projects.create({ title: "Scripts", workspaceRoot: scripts });
      // The runner connects to the board by itself, as one set up with `connect` does.
      const { token } = home.server.ctx.services.devices.add({ kind: "runner", name: "laptop" });
      createConnectionFile(runnerHome).write({
        url: home.server.url,
        token,
        board: { instanceId: home.server.ctx.instanceId, name: "Main" },
      });
      await vi.waitFor(
        async () => {
          const preview = await home.json<MigrationPreview>(`${LOCAL_MIGRATION_PATH}/preview`);
          expect(preview.machines.map((m) => m.reach)).toEqual(["connected"]);
        },
        { timeout: 10_000, interval: 50 },
      );

      // Every board is archived by the time the machines are pointed: the runner is still reached over its connection,
      // and told the address the owner typed, as it is on this computer.
      const migration = await migrate(home, cloud);
      expect(migration.machines.map((m) => m.state)).toEqual(["joined"]);
      expect(createConnectionFile(runnerHome).read()).toMatchObject({ url: cloud.server.url });
      const onCortex = cloud.host.store.machines.byInstance(runner.ctx.instanceId)!;
      expect(onCortex).toBeTruthy();

      // Once it was one of Cortex's machines, Cortex set the folders it couldn't when the board arrived.
      const main = [...arrived(cloud).values()][0]!.ctx;
      const projects = main.services.projects.list();
      expect(projects.find((p) => p.title === "Scripts")?.onMachine).toEqual({
        machineId: onCortex.id,
        folder: scripts,
        remote: null,
      });
      // The repository's folder is its checkout on the runner now, so the owner has none left to choose. The migration
      // was done only after that, so nothing showed the folders as waiting once it was.
      expect(migration.boards[0]!.checkouts).toEqual([]);
      expect(whileSetting).toEqual(["machines"]);
      const cortexMove = cloud.host.store.moves.all("cortex")[0]!;
      expect(cortexMove.data.unplaced).toEqual([]);
    } finally {
      await runner.close();
      rmSync(runnerHome, { recursive: true, force: true });
    }
  }, 45_000);

  it("puts the folders on Cortex's own runner when Cortex runs on this computer", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex({ cortexOwnRunner: () => "cortex-runner" })]);
    const mine = cloud.server.ctx.services.fleet.add({
      instanceId: "cortex-runner",
      name: "this computer",
      routes: [{ kind: "socket", deviceId: "cortex-runner" }],
    });
    const { folder } = await seed(home);
    const scripts = mkdtempSync(join(tmpdir(), "scripts-"));
    home.server.ctx.services.projects.create({ title: "Scripts", workspaceRoot: scripts });

    const migration = await migrate(home, cloud);
    expect(migration.stage).toBe("done");
    const main = [...arrived(cloud).values()][0]!.ctx;
    expect(main.services.projects.list().find((p) => p.title === "Scripts")?.onMachine).toEqual({
      machineId: mine.id,
      folder: scripts,
      remote: null,
    });
    // The repository's checkout was tried on it: it isn't connected in this test, which the owner is told.
    const [note] = migration.boards[0]!.checkouts;
    expect(note).toContain(folder);
    expect(note).not.toContain("isn't one of Cortex's machines");
  });

  it("tells the owner when Cortex's day to point machines is over", async () => {
    const [home, cloud] = await Promise.all([computer({ moveFetch: facing(TAILNET_CORTEX) }), cortex()]);
    await seed(home);
    const machines = withMachines(home);
    await migrate(home, cloud);
    for (const move of cloud.host.store.moves.all("cortex")) {
      cloud.host.store.moves.put({
        ...move,
        data: { ...move.data, pointUntil: new Date(Date.now() - 1).toISOString() },
      });
    }
    machines.reach(machines.laptop.id);
    const again = await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/machines`, { method: "POST" });
    expect(again.machines.find((m) => m.name === "laptop")?.why).toContain(
      "The migration's day to point machines is over. Add them in Machines with a code.",
    );
  });

  it("points no machine at a Cortex that answers on this computer only, and says how to open it up", async () => {
    const [home, cloud] = await Promise.all([computer({ moveFetch: facing(null, false) }), cortex()]);
    await seed(home);
    const machines = withMachines(home);
    const migration = await migrate(home, cloud);
    expect(migration.stage).toBe("done");
    expect(migration.machines.map((m) => [m.name, m.state])).toEqual([
      ["engine", "unreached"],
      ["laptop", "unreached"],
    ]);
    expect(migration.machines[0]!.why).toContain("_BIND=private on a tailnet");
    expect(migration.machines[0]!.command).toContain("connect <Cortex's address> <code>");
    expect(machines.told).toEqual([]);
  });

  it("gives machines the address Cortex has for them, and says when it has none of its own", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const machines = withMachines(home);
    // The tests' Cortex listens, but its only address is this computer's, which is no use to another machine.
    const migration = await migrate(home, cloud);
    expect(migration.machines[0]!.why).toContain("no address of its own to give machines");
    expect(machines.told).toEqual([]);
    // Cortex's own answer, once it knows its public address: the one its Add machine gives.
    Object.assign(cloud.host.config, { signIn: { ...cloud.host.config.signIn!, origin: "https://cortex.test" } });
    const move = cloud.host.store.moves.all("cortex")[0]!;
    expect(cloud.host.moves.cortex!.status(move)).toMatchObject({
      machineUrl: "https://cortex.test",
      machineListens: true,
    });
  });

  it("moves the boards one after the other when the server starts again mid-way", async () => {
    const cloud = await cortex();
    // The first board's copy waits at its first part while the moves resume, as after a restart.
    let reached!: () => void;
    const atPart = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    const moveFetch: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (!held && /\/moves\/[a-z0-9]+\/(parts|images)\//.test(url)) {
        held = true;
        reached();
        await gate;
      }
      return fetch(input, init);
    };
    const home = await computer({ moveFetch });
    await seed(home);
    await home.add("Side");
    const started = await home.json<StartedMigration>(LOCAL_MIGRATION_PATH, {
      method: "POST",
      json: { cortexUrl: cloud.server.url },
    });
    await allow(await ownerBrowser(cloud), started.allowUrl);
    await atPart;
    home.host.moves.computer!.resume();
    home.host.moves.migration!.resume();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The second board waits its turn: nothing of it has changed.
    expect((await current(home)).boards.map((b) => b.stage)).toEqual(["copying", "checking"]);
    expect((await home.list()).map((b) => b.state)).toEqual(["archived", "open"]);
    // On Cortex each board has its own hour once it starts; the one waiting has the time of those before it too.
    const hours = cloud.host.store.moves
      .all("cortex")
      .map((m) => (Date.parse(String(m.data.copyUntil)) - Date.now()) / 3_600_000)
      .sort((a, b) => a - b);
    expect(hours[0]).toBeCloseTo(1, 1);
    expect(hours[1]).toBeCloseTo(2, 1);
    release();
    await home.host.moves.migration!.idle();
    const done = await current(home);
    expect([done.stage, done.boards.map((b) => b.stage)]).toEqual(["done", ["done", "done"]]);
  });

  it("takes a held task back from its machine before moving its board", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task } = await seed(home);
    const ctx = home.host.moving.contextOf(home.host.defaultId())!;
    const machine = ctx.services.fleet.add({
      instanceId: "i-held",
      name: "engine",
      routes: [{ kind: "direct", url: "http://100.64.0.1:4318" }],
    });
    const hold = ctx.db.prepare(
      "INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id) VALUES (?, ?, ?, 0)",
    );
    hold.run(task.id, machine.id, AT);
    // The machine gives it back when asked.
    const pullBack = vi.spyOn(ctx.integrations.fleetSync, "pullBack").mockImplementation(async (taskId) => {
      ctx.db.prepare("DELETE FROM task_holds WHERE task_id = ?").run(taskId);
      return undefined as never;
    });
    const migration = await migrate(home, cloud);
    expect(pullBack).toHaveBeenCalledWith(task.id, {}, "migration");
    expect(migration.stage).toBe("done");
    const main = arrived(cloud).get(`${home.host.list()[0]!.name} 2`) ?? [...arrived(cloud).values()][0]!;
    expect(main.ctx.services.tasks.resolveId(`#${task.number}`)).toBe(task.id);
  });

  it("stops at a board whose held task stays on its machine, keeping the boards before it on Cortex", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const side = await home.add("Side");
    const ctx = home.host.moving.contextOf(side.id)!;
    const project = ctx.services.projects.create({ title: "Side work" });
    const task = ctx.services.tasks.create({ projectId: project.id, title: "Still running there" });
    const machine = ctx.services.fleet.add({
      instanceId: "i-busy",
      name: "engine",
      routes: [{ kind: "direct", url: "http://100.64.0.1:4318" }],
    });
    ctx.db
      .prepare("INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id) VALUES (?, ?, ?, 0)")
      .run(task.id, machine.id, AT);
    vi.spyOn(ctx.integrations.fleetSync, "pullBack").mockRejectedValue(new Error("an agent is at work on it"));
    const migration = await migrate(home, cloud);
    expect(migration.stage).toBe("failed");
    expect(migration.boards.map((b) => b.stage)).toEqual(["done", "failed"]);
    expect(migration.error).toContain("1 board(s) before it are on Cortex already");
    expect(migration.error).toContain(`#${task.number} Still running there: held by engine`);
    // Side runs here again; Main is on Cortex.
    expect((await home.list()).map((b) => [b.name, b.state])).toEqual([
      ["Main", "archived"],
      ["Side", "open"],
    ]);
    expect(arrived(cloud).size).toBe(1);
    // Main is on Cortex all the same, so its old copy can go.
    expect(migration.oldBoards).toEqual(["Main"]);
    await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/remove-old`, { method: "POST" });
    expect((await home.list()).map((b) => b.name)).not.toContain("Main");
  });

  it("turns every board here back on when the owner cancels, and Cortex keeps none of them", async () => {
    const cloud = await cortex();
    // The owner cancels as the first board's first part is copied; the second board never starts.
    let cancelled: Promise<Response> | null = null;
    let home: BoardsServer;
    const moveFetch: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (!cancelled && /\/moves\/[a-z0-9]+\/(parts|images)\//.test(url)) {
        cancelled = home.request(`${LOCAL_MIGRATION_PATH}/cancel`, { method: "POST" });
        await cancelled;
      }
      return fetch(input, init);
    };
    home = await computer({ moveFetch });
    await seed(home);
    await home.add("Side");
    const migration = await migrate(home, cloud);
    expect((await cancelled!)?.status).toBe(200);
    expect([migration.stage, migration.error]).toEqual(["cancelled", null]);
    expect(migration.boards.map((b) => b.stage)).toEqual(["cancelled", "cancelled"]);
    expect((await home.list()).map((b) => [b.state, b.moved ?? null])).toEqual([
      ["open", null],
      ["open", null],
    ]);
    expect(cloud.host.list()).toHaveLength(1);
  });

  it("refuses to start while an agent works on a task, naming the board", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { task } = await seed(home);
    home.server.ctx.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: "6f1c2a52-8a43-4d0e-9a35-0d4b5e2f7c11", cwd: "/work" } },
      "claude-code",
    );
    const res = await home.request(LOCAL_MIGRATION_PATH, { method: "POST", json: { cortexUrl: cloud.server.url } });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Do it");
    expect((await home.list()).map((b) => b.state)).toEqual(["open"]);
  });

  it("removes the old boards only when the owner asks, once it is done", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const early = await home.request(`${LOCAL_MIGRATION_PATH}/remove-old`, { method: "POST" });
    expect(early.status).toBe(409);
    await migrate(home, cloud);
    expect((await home.list()).map((b) => b.state)).toEqual(["archived"]);
    expect((await current(home)).oldBoards).toEqual(["Main"]);
    const removed = await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/remove-old`, { method: "POST" });
    expect([removed.oldRemoved, removed.oldBoards]).toEqual([true, []]);
    // The moved board is gone; an empty board takes its place, as deleting a moved board leaves.
    expect((await home.list()).map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    expect(arrived(cloud).size).toBe(1);
  });

  it("brings a board restored after it in a migration of its own, and removes both old boards together", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const later = await home.add("Later");
    expect((await home.request(`${BOARDS_PATH}/${later.id}/archive`, { method: "POST" })).status).toBe(200);
    const first = await migrate(home, cloud);
    expect(first.boards.map((b) => b.boardName)).toEqual(["Main"]);
    expect((await home.request(`${BOARDS_PATH}/${later.id}/restore`, { method: "POST" })).status).toBe(200);
    // Main is on Cortex already, so it isn't among the boards that stay behind.
    expect((await home.json<MigrationPreview>(`${LOCAL_MIGRATION_PATH}/preview`)).archived).toEqual([]);
    const second = await migrate(home, cloud);
    expect([second.stage, second.boards.map((b) => b.boardName)]).toEqual(["done", ["Later"]]);
    expect(arrived(cloud).size).toBe(2);
    await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/remove-old`, { method: "POST" });
    // Both old boards are gone, the first migration's too.
    expect((await home.list()).filter((b) => b.name === "Main" || b.name === "Later")).toEqual([]);
  });

  it("removes the old copy of a board turned back on and migrated again once", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const mainId = home.host.defaultId();
    await migrate(home, cloud);
    expect((await home.request(`${BOARDS_PATH}/${mainId}/restore`, { method: "POST" })).status).toBe(200);
    const second = await migrate(home, cloud);
    expect([second.stage, second.oldBoards]).toEqual(["done", ["Main"]]);
    const removed = await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/remove-old`, { method: "POST" });
    expect([removed.oldRemoved, removed.oldBoards]).toEqual([true, []]);
    expect((await home.list()).map((b) => b.id)).not.toContain(mainId);
  });

  it("is refused by an agent's request, which sends no Origin", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const res = await fetch(`${home.server.url}${LOCAL_MIGRATION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cortexUrl: cloud.server.url }),
    });
    expect(res.status).toBe(403);
  });
});
