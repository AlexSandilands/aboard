import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SAIL_ENGINE,
  FLEET_PAIR_PATH,
  FLEET_STATUS_PATH,
  FLEET_STORES_PATH,
  limitsOf,
  SAIL_START_PLANNED,
  taskLabel,
  type PairMachineResult,
  type SailLimits,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { AppContext } from "../app.ts";
import { boardMcpUrl, boardUrlOf, type Config } from "../config.ts";
import { createSettingsRepo } from "../db/repos/settings.ts";
import { createWorkingCopiesRepo } from "../db/repos/workingCopies.ts";
import { createSql } from "../db/repos/sql.ts";
import { startServer, type RunningServer } from "../server.ts";
import { agentHold, roomOnMachine } from "../sail/limits.ts";
import type { Services } from "../services/types.ts";
import { SAIL_MACHINE_TOTALS_KEY } from "../services/sailKeys.ts";
import { withoutProcesses } from "../test/harness.ts";
import type { StoreContext } from "./stores.ts";
import { serverConfig } from "../test/serverConfig.ts";

// A runner's stores (ADR 0038): one for each board of the server it works for, behind one front door.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const SERVER = { instanceId: "6f1c2a3e-1b2c-4d5e-8f90-123456789abc", name: "desk" };

async function runner(config: Partial<Config> = {}): Promise<RunningServer & { config: Config }> {
  const full = serverConfig({ role: "runner", ...config });
  const server = await startServer(full, withoutProcesses({ log: quiet }));
  cleanups.push(async () => {
    await server.close();
    if (!config.homeDir) rmSync(full.homeDir, { recursive: true, force: true });
  });
  return Object.assign(server, { config: full });
}

async function paired(server: RunningServer): Promise<string> {
  const { code } = server.ctx.services.fleetAuth.createPairingCode();
  const res = await fetch(`${server.url}${FLEET_PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, board: SERVER }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as PairMachineResult).token;
}

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
/** The machine's limits for every board, as a board's Sail config leaves them in a store. */
const HOUR = 60 * 60_000;

const setTotals = (ctx: AppContext, totals: SailLimits) =>
  createSettingsRepo(createSql((ctx as StoreContext).db)).set(SAIL_MACHINE_TOTALS_KEY, totals);

const call = (server: RunningServer, path: string, token?: string) =>
  fetch(`${server.url}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

describe("a runner's stores", () => {
  it("gives a board's calls to its own store, made by the server's first call, and the rest to the first", async () => {
    const server = await runner();
    const token = await paired(server);
    expect(server.contexts()).toHaveLength(1);

    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`)).status).toBe(401);
    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`, "id.wrong")).status).toBe(401);
    expect(server.contexts()).toHaveLength(1);

    const status = await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    expect(status.status).toBe(200);
    const [first, store] = server.contexts();
    expect(store).toBeDefined();
    // One machine: whichever store answers, it is the same one.
    expect(store!.instanceId).toBe(first!.instanceId);
    expect(store!.config.basePath).toBe("/b/work1234");
    // Its runs, sessions and threads are given its own address, and so reach this board's store and no other.
    expect(boardMcpUrl(store!.config)).toMatch(/\/b\/work1234\/mcp$/);
    expect(boardUrlOf(store!.config)).toMatch(/\/b\/work1234$/);
    expect(boardMcpUrl(first!.config)).toMatch(/:\d+\/mcp$/);

    // The same number on two boards, each in its own store.
    first!.services.workingCopies.setNumbering("E", 0);
    store!.services.workingCopies.setNumbering("E", 0);
    const mine = first!.services.tasks.create({ title: "Mine", projectId: first!.services.projects.general().id });
    const theirs = store!.services.tasks.create({ title: "Theirs", projectId: store!.services.projects.general().id });
    expect(taskLabel(mine)).toBe(taskLabel(theirs));
    expect(() => first!.services.tasks.summary(theirs.id)).toThrow(/not found/);

    // An agent of the board's run, at the address its run was given; nothing at a board the machine has no store of.
    const read = await call(server, `/b/work1234/api/tasks/${theirs.id}`);
    expect(((await read.json()) as { title: string }).title).toBe("Theirs");
    expect((await call(server, `/b/none5678/api/tasks/${theirs.id}`)).status).toBe(404);
    expect(server.contexts()).toHaveLength(2);
  });

  it("answers an older server, which names no board, from the first store", async () => {
    const server = await runner();
    const token = await paired(server);
    const res = await call(server, FLEET_STATUS_PATH, token);
    expect(res.status).toBe(200);
    expect(server.contexts()).toHaveLength(1);
  });

  it("removes the store of a deleted board and nothing but a board's store", async () => {
    const parent = mkdtempSync(join(tmpdir(), "runner-parent-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const keep = join(parent, "keep.txt");
    writeFileSync(keep, "mine");
    mkdirSync(join(parent, "home"));
    const server = await runner({ homeDir: join(parent, "home") });
    const token = await paired(server);
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const remove = (id: string) =>
      fetch(`${server.url}${FLEET_STORES_PATH}/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });

    // Each would be a folder inside `parent`, made for this test, if the id weren't checked.
    for (const id of ["..%2F..", "work1234%2F.."]) expect((await remove(id)).status).toBe(409);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(join(parent, "home", "boards", "work1234"))).toBe(true);
    expect((await remove("work1234")).status).toBe(204);
    expect(existsSync(join(parent, "home", "boards", "work1234"))).toBe(false);
  });

  it("opens the stores it has at its next start, and the others when one can't be opened", async () => {
    const first = await runner();
    const token = await paired(first);
    await call(first, `/b/work1234${FLEET_STATUS_PATH}`, token);
    first.contexts()[1]!.services.settings.update({ machineName: "kept" });
    const { homeDir } = first.config;
    await first.close();
    // Not a database.
    mkdirSync(join(homeDir, "boards", "bad12345"), { recursive: true });
    writeFileSync(join(homeDir, "boards", "bad12345", "data.sqlite"), "not sqlite");

    // Before the runner's own: cleanups run last first, and Windows won't remove a folder whose files are open.
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true }));
    const again = await runner({ homeDir });
    expect(again.contexts()).toHaveLength(2);
    const refused = await call(again, `/b/bad12345${FLEET_STATUS_PATH}`, token);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("couldn't open its store");
    expect((await call(again, `/b/work1234${FLEET_STATUS_PATH}`, token)).status).toBe(200);
  });

  it("keeps what is set on the machine the same in every store, and counts the work of all of them", async () => {
    const server = await runner();
    const token = await paired(server);
    server.ctx.services.settings.update({ machineName: "engine" });
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const store = server.contexts()[1]!;
    expect(store.services.settings.get().machineName).toBe("engine");
    server.ctx.services.settings.update({ machineName: "engine 2", t3Token: "secret" });
    expect(store.services.settings.get().machineName).toBe("engine 2");
    expect(store.services.settings.get().t3TokenSet).toBe(true);
    // One updater for the machine.
    expect(store.integrations.runnerHost.updater).toBe(server.ctx.integrations.runnerHost.updater);
    expect(store.services.fleetAuth.pairings()[0]?.board.instanceId).toBe(SERVER.instanceId);
  });

  it("holds each board's Sail to the machine's limits for all of them, and lets a waiting board take its turn", async () => {
    const server = await runner();
    const token = await paired(server);
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const [first, second] = server.contexts().map((ctx) => ctx.services);
    const totals = { ...limitsOf(DEFAULT_SAIL_ENGINE), maxConcurrent: 2, dailyRunCap: 3 };
    const at = new Date();
    // Without the machine's limits (a board that is the server's only one) a store goes by its own alone.
    expect(second!.sail.machineShare(at)).toBeNull();
    for (const ctx of server.contexts()) setTotals(ctx, totals);
    for (const store of [first!, second!]) store.workingCopies.setNumbering("E", 0);

    const start = (store: Services, key: string) => {
      const task = store.tasks.create({ projectId: store.projects.general().id, title: key });
      const run = store.sail.record({
        automation: "review_prs",
        candidate: { dedupeKey: key, summary: "review", taskId: task.id },
        dryRun: false,
      })!;
      store.sail.start(run.id);
      return run;
    };
    const engine = (store: Services) => ({ ...store.sail.engine(), maxConcurrent: 2 });

    // One agent on the first board: the second still has room, and the machine one slot.
    const one = start(first!, "one");
    expect(second!.sail.machineShare(at)).toMatchObject({ active: 1, started: 1, waiting: 0 });
    expect(agentHold(second!, engine(second!), at)).toBeNull();
    // Both slots taken across the two: neither starts another, though each board's own limit has room.
    const two = start(second!, "two");
    expect(agentHold(first!, engine(first!), at)).toBe("concurrency");
    expect(agentHold(second!, engine(second!), at)).toBe("concurrency");

    // With one slot free and the second board's task waiting, the first, already at its share, leaves it to the second.
    second!.sail.finish(two.id, { status: "succeeded", summary: "done" });
    const waiting = second!.tasks.create({
      projectId: second!.projects.general().id,
      title: "Waiting",
      status: "planned",
      plan,
      sail: true,
    });
    second!.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" });
    // A task the second board only has as a reference (another's blocker, say) isn't its to start: no turn for it.
    const copies = (index: number) => createWorkingCopiesRepo(createSql((server.contexts()[index] as StoreContext).db));
    const copy = (taskId: string, role: "held" | "reference") =>
      copies(1).upsert({ taskId, role, lastEventId: 0, loggedState: null, createdAt: at.toISOString() });
    copy(waiting.id, "reference");
    expect(roomOnMachine(first!.sail.machineShare(at), 1)).toBe(1);
    copy(waiting.id, "held");
    expect(roomOnMachine(first!.sail.machineShare(at), 1)).toBe(0);
    expect(roomOnMachine(second!.sail.machineShare(at), 0)).toBe(1);
    // Nor in the second board's own quiet hours, when it couldn't start it if a slot came free.
    const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const quietNow = {
      enabled: true,
      start: hhmm(new Date(at.getTime() - HOUR)),
      end: hhmm(new Date(at.getTime() + HOUR)),
    };
    const awake = second!.sail.engine().quietHours;
    second!.sail.updateEngine({ quietHours: quietNow });
    expect(roomOnMachine(first!.sail.machineShare(at), 1)).toBe(1);
    second!.sail.updateEngine({ quietHours: awake });
    expect(roomOnMachine(first!.sail.machineShare(at), 1)).toBe(0);

    // The day's runs count across the boards too: three started, the machine's cap.
    first!.sail.finish(one.id, { status: "succeeded", summary: "done" });
    const three = start(first!, "three");
    first!.sail.finish(three.id, { status: "succeeded", summary: "done" });
    expect(agentHold(second!, engine(second!), at)).toBe("daily run cap");
  });

  it("gives an agent's call at the machine's one address to the store of the board it names, and refuses an unclear one", async () => {
    const server = await runner();
    const token = await paired(server);
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const [first, second] = server.contexts().map((ctx) => ctx.services);
    for (const store of [first!, second!]) store.workingCopies.setNumbering("E", 0);
    const mine = first!.tasks.create({ title: "Mine", projectId: first!.projects.general().id });
    const theirs = second!.tasks.create({ title: "Theirs", projectId: second!.projects.general().id });
    const only = second!.tasks.create({ title: "Only theirs", projectId: second!.projects.general().id });

    const tool = async (name: string, args: Record<string, unknown>, at = "") => {
      const res = await fetch(`${server.url}${at}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
      });
      const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      return { text: body.result.content.map((c) => c.text).join("\n"), isError: body.result.isError === true };
    };

    // A number both boards use is never guessed: both ids, to call again with.
    const unclear = await tool("get_task", { task: taskLabel(mine) });
    expect(unclear.isError).toBe(true);
    expect(unclear.text).toContain(mine.id);
    expect(unclear.text).toContain(theirs.id);
    // An id, or a number only one board has, is that board's.
    expect((await tool("get_task", { task: theirs.id })).text).toContain("Theirs");
    expect((await tool("get_task", { task: mine.id })).text).toContain("Mine");
    expect((await tool("get_task", { task: taskLabel(only) })).text).toContain("Only theirs");
    // A project of one board's store.
    const project = second!.projects.create({ title: "Errands" });
    expect((await tool("list_tasks", { projectId: project.id })).isError).toBe(false);
    // Several calls in one message may each be for another board, so a batch is refused rather than given to the first.
    const batch = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "get_task", arguments: { task: taskLabel(mine) } },
        },
      ]),
    });
    expect(await batch.json()).toMatchObject({
      error: { code: -32600, message: expect.stringContaining("one tool call") },
    });
    // At a store's own address, as its runs are given, nothing is routed: that board's alone.
    expect((await tool("get_task", { task: taskLabel(mine) }, "/b/work1234")).text).toContain("Theirs");
    // The REST route of a task, as a script on the machine calls it.
    const rest = await fetch(`${server.url}/api/tasks/${theirs.id}`);
    expect(((await rest.json()) as { title: string }).title).toBe("Theirs");
    expect((await fetch(`${server.url}/api/tasks/${encodeURIComponent(taskLabel(mine))}`)).status).toBe(409);
    // A reference that can't be decoded is the first store's to answer, not a crash at the door.
    expect((await fetch(`${server.url}/api/tasks/%E0%A4%A`)).status).toBeLessThan(500);
  });

  it("asks the guard before it looks for the board an agent's call names", async () => {
    const server = await runner({ token: "the-board-token" });
    const token = await paired(server);
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const [first, second] = server.contexts().map((ctx) => ctx.services);
    for (const store of [first!, second!]) store.workingCopies.setNumbering("E", 0);
    const mine = first!.tasks.create({ title: "Mine", projectId: first!.projects.general().id });
    second!.tasks.create({ title: "Theirs", projectId: second!.projects.general().id });

    const unclear = (headers: Record<string, string>, at = "") =>
      fetch(`${server.url}${at}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "get_task", arguments: { task: taskLabel(mine) } },
        }),
      });
    // Without the board's token, or forwarded by a proxy for another computer: refused, and nothing of either task.
    for (const res of [
      await unclear({}),
      await unclear({ authorization: "Bearer the-board-token", "x-forwarded-for": "10.0.0.9" }),
    ]) {
      expect([401, 403]).toContain(res.status);
      const text = await res.text();
      expect(text).not.toContain("Mine");
      expect(text).not.toContain(mine.id);
    }
    const rest = await fetch(`${server.url}/api/tasks/${encodeURIComponent(taskLabel(mine))}`);
    expect(rest.status).toBe(401);
    expect(await rest.text()).not.toContain(mine.id);
    // Nor whether the machine has a store of a board.
    expect((await fetch(`${server.url}/b/none5678/api/tasks/${mine.id}`)).status).toBe(401);
    // With it, the unclear call is refused with both ids, as before.
    const allowed = await unclear({ authorization: "Bearer the-board-token" });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain(mine.id);
  });
});
