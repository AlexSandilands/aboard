import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FLEET_JOIN_SERVER_PATH,
  LOCAL_MIGRATION_PATH,
  type MigrationPreview,
  type MigrationView,
  type StartedMigration,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopServers, type BoardsServer } from "../test/boards.ts";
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

  it("re-points a connected machine, and gives the command for one that isn't", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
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
    // The engine is connected and answers; the laptop isn't. The board is opened again as it is archived, so each
    // context the migration reaches it by is given the same fleet.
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

    const preview = await home.json<MigrationPreview>(`${LOCAL_MIGRATION_PATH}/preview`);
    expect(preview.machines.map((m) => [m.name, m.reach])).toEqual([
      ["engine", "connected"],
      ["laptop", "unreachable"],
    ]);
    const migration = await migrate(home, cloud);
    expect(migration.stage).toBe("done");
    expect(migration.machines.map((m) => [m.name, m.state, m.command])).toEqual([
      ["engine", "joined", null],
      ["laptop", "unreached", expect.stringContaining(`connect ${cloud.server.url} <code>`)],
    ]);
    // The engine was given Cortex's address and a join code of the board that moved there.
    expect(told).toEqual([{ url: cloud.server.url, code: expect.any(String) }]);

    // The owner connects the laptop later and asks again: only it is tried, and the engine stays joined.
    told.length = 0;
    reachable = new Set([engine.id, laptop.id]);
    const again = await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/machines`, { method: "POST" });
    expect(again.machines.map((m) => [m.name, m.state])).toEqual([
      ["engine", "joined"],
      ["laptop", "joined"],
    ]);
    expect(told).toEqual([{ url: cloud.server.url, code: expect.any(String) }]);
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
    const removed = await home.json<MigrationView>(`${LOCAL_MIGRATION_PATH}/remove-old`, { method: "POST" });
    expect(removed.oldRemoved).toBe(true);
    // The moved board is gone; an empty board takes its place, as deleting a moved board leaves.
    expect((await home.list()).map((b) => [b.state, b.moved ?? null])).toEqual([["open", null]]);
    expect(arrived(cloud).size).toBe(1);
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
