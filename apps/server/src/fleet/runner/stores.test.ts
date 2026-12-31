import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SAIL_ENGINE,
  FLEET_SETTINGS_PATH,
  FLEET_STATUS_PATH,
  FLEET_STORES_PATH,
  limitsOf,
  taskLabel,
  type SailLimits,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { AppContext } from "../../app.ts";
import { boardMcpUrl, boardUrlOf, type Config } from "../../config.ts";
import { createSettingsRepo } from "../../db/repos/settings.ts";
import { createSql } from "../../db/repos/sql.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { CONNECTION_PAIRING_ID } from "./outward.ts";
import { agentsFull } from "../../sail/limits.ts";
import type { Services } from "../../services/types.ts";
import { SAIL_MACHINE_TOTALS_KEY } from "../../services/sailKeys.ts";
import { defaultRunGit, type RunGit } from "../../integrations/backup/backup.ts";
import { git } from "../../test/gitRepo.ts";
import { withoutProcesses } from "../../test/harness.ts";
import type { StoreContext } from "./stores.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { ownFetch } from "../../test/ownFetch.ts";

// A runner's stores (ADR 0038): one for each board of the server it works for, behind one front door.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const SERVER = { instanceId: "6f1c2a3e-1b2c-4d5e-8f90-123456789abc", name: "desk" };

async function runner(
  config: Partial<Config> = {},
  overrides: { runGit?: RunGit } = {},
): Promise<RunningServer & { config: Config }> {
  const full = serverConfig({ role: "runner", ...config });
  const server = await startServer(full, withoutProcesses({ log: quiet, ...overrides }));
  cleanups.push(async () => {
    await server.close();
    if (!config.homeDir) rmSync(full.homeDir, { recursive: true, force: true });
  });
  return Object.assign(server, { config: full });
}

/** The server this runner works for, as its calls over the connection come (outward.ts). */
const FROM_SERVER = {
  tokenId: CONNECTION_PAIRING_ID,
  board: SERVER,
  pairedAt: new Date().toISOString(),
  lastUsedAt: null,
};

/** A call of the server's, over the connection the runner opened to it; a call to its listener with none. */
const call = (server: RunningServer, path: string, from?: typeof FROM_SERVER, init: RequestInit = {}) =>
  from
    ? Promise.resolve(server.fetch(new Request(`${server.url}${path}`, init), undefined, from))
    : ownFetch(`${server.url}${path}`, init);

const setTotals = (ctx: AppContext, totals: SailLimits) =>
  createSettingsRepo(createSql((ctx as StoreContext).db)).set(SAIL_MACHINE_TOTALS_KEY, totals);

describe("a runner's stores", () => {
  it("gives a board's calls to its own store, made by the server's first call, and the rest to the first", async () => {
    const server = await runner();
    const token = FROM_SERVER;
    expect(server.contexts()).toHaveLength(1);

    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`)).status).toBe(401);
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

  it("takes the machine's switch for passing on a yes in every store, whichever board sent it", async () => {
    const server = await runner();
    for (const board of ["work1234", "play5678"]) {
      expect((await call(server, `/b/${board}${FLEET_STATUS_PATH}`, FROM_SERVER)).status).toBe(200);
    }
    const passes = () => server.contexts().map((ctx) => ctx.services.workingCopies.passesOnYes());
    const send = async (board: string, passesOnYes: boolean) => {
      const res = await call(server, `/b/${board}${FLEET_SETTINGS_PATH}`, FROM_SERVER, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: {}, passesOnYes }),
      });
      expect(res.status).toBe(204);
    };
    expect(passes()).toEqual([false, false, false]);
    await send("work1234", true);
    expect(passes()).toEqual([true, true, true]);
    // One left on would keep the tool listed for every agent here.
    await send("play5678", false);
    expect(passes()).toEqual([false, false, false]);
  });

  it("lists the tools that start threads as the board that last sent the setting has it, whichever store is first", async () => {
    const server = await runner();
    for (const board of ["work1234", "play5678"]) {
      expect((await call(server, `/b/${board}${FLEET_STATUS_PATH}`, FROM_SERVER)).status).toBe(200);
    }
    const send = async (path: string, settings: Record<string, unknown>) => {
      const res = await call(server, `${path}${FLEET_SETTINGS_PATH}`, FROM_SERVER, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings }),
      });
      expect(res.status).toBe(204);
    };
    const offered = async () => {
      const res = await call(server, "/mcp", undefined, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      return (await res.text()).includes('"start_task_thread"');
    };
    // The first store's board, archived after this, sends nothing any more.
    await send("", { agentT3Threads: true });
    expect(await offered()).toBe(true);
    await send("/b/play5678", { agentT3Threads: false });
    expect(await offered()).toBe(false);
    await send("/b/work1234", { agentT3Threads: true });
    expect(await offered()).toBe(true);
    // A server that doesn't send it says nothing about it.
    await send("/b/play5678", { autoReview: true });
    expect(server.contexts().map((ctx) => ctx.services.settings.get().agentT3Threads)).toEqual([true, true, true]);
  });

  it("lets no board's folder project use the runner's folder or another board's store", async () => {
    const server = await runner();
    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`, FROM_SERVER)).status).toBe(200);
    expect((await call(server, `/b/play5678${FLEET_STATUS_PATH}`, FROM_SERVER)).status).toBe(200);
    const [first, work, play] = server.contexts();
    const playFolder = join(server.config.homeDir, "boards", "play5678");
    const mapped = (ctx: AppContext, folder: string) =>
      ctx.services.workingCopies.folderProject({ id: "p-1", title: "Notes", remote: null, remoteUrl: null, folder });
    expect(play).toBeDefined();
    await expect(mapped(work!, playFolder)).rejects.toThrow(/runner's own/);
    await expect(mapped(work!, server.config.homeDir)).rejects.toThrow(/runner's own/);
    await expect(mapped(first!, playFolder)).rejects.toThrow(/runner's own/);
  });

  it("answers an older server, which names no board, from the first store", async () => {
    const server = await runner();
    const token = FROM_SERVER;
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
    const token = FROM_SERVER;
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const remove = (id: string) => call(server, `${FLEET_STORES_PATH}/${id}`, token, { method: "DELETE" });

    // Each would be a folder inside `parent`, made for this test, if the id weren't checked.
    for (const id of ["..%2F..", "work1234%2F.."]) expect((await remove(id)).status).toBe(409);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(join(parent, "home", "boards", "work1234"))).toBe(true);
    expect((await remove("work1234")).status).toBe(204);
    expect(existsSync(join(parent, "home", "boards", "work1234"))).toBe(false);
  });

  it("keeps a deleted board's store while a worktree in it has uncommitted changes, and removes clean ones by git", async () => {
    const parent = mkdtempSync(join(tmpdir(), "runner-dirty-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(join(parent, "home"));
    const server = await runner({ homeDir: join(parent, "home") });
    const token = FROM_SERVER;
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const worktrees = join(parent, "home", "boards", "work1234", "worktrees");
    const repo = join(parent, "checkout");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "init");
    const clean = join(worktrees, "sessions", "checkout", "clean");
    const dirty = join(worktrees, "sessions", "checkout", "dirty");
    git(repo, "worktree", "add", "-q", "-b", "clean", clean);
    git(repo, "worktree", "add", "-q", "-b", "dirty", dirty);
    const unsaved = join(dirty, "wip.txt");
    writeFileSync(unsaved, "uncommitted");
    const remove = () => call(server, `${FLEET_STORES_PATH}/work1234`, token, { method: "DELETE" });

    const refused = await remove();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(/aren't committed/);
    expect(existsSync(unsaved)).toBe(true);
    expect(server.contexts()).toHaveLength(2);

    rmSync(unsaved);
    expect((await remove()).status).toBe(204);
    expect(existsSync(join(parent, "home", "boards", "work1234"))).toBe(false);
    // Git was told, so the checkout lists no worktree that is gone; their branches stay.
    expect(git(repo, "worktree", "list", "--porcelain")).not.toMatch(/prunable/);
    expect(git(repo, "branch", "--list")).toMatch(/dirty/);
  });

  it("keeps a deleted board's store when a worktree gets changes while it is being removed", async () => {
    const parent = mkdtempSync(join(tmpdir(), "runner-late-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(join(parent, "home"));
    const worktrees = join(parent, "home", "boards", "work1234", "worktrees");
    const late = join(worktrees, "sessions", "checkout", "late");
    let looks = 0;
    // An editor writes just after the first look: git sees the change only at the second.
    const runGit: RunGit = async (args, cwd, env) => {
      if (args[0] === "status" && cwd === late && ++looks === 2) writeFileSync(join(late, "wip.txt"), "late");
      return defaultRunGit(args, cwd, env);
    };
    const server = await runner({ homeDir: join(parent, "home") }, { runGit });
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, FROM_SERVER);
    const repo = join(parent, "checkout");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "init");
    git(repo, "worktree", "add", "-q", "-b", "late", late);

    const refused = await call(server, `${FLEET_STORES_PATH}/work1234`, FROM_SERVER, { method: "DELETE" });
    expect(refused.status).toBe(409);
    expect(readFileSync(join(late, "wip.txt"), "utf8")).toBe("late");
    // The store still answers: nothing of it was closed.
    expect((await call(server, `/b/work1234${FLEET_STATUS_PATH}`, FROM_SERVER)).status).toBe(200);
  });

  it("takes no call for a board's store while it is being removed", async () => {
    const parent = mkdtempSync(join(tmpdir(), "runner-closing-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(join(parent, "home"));
    const worktrees = join(parent, "home", "boards", "work1234", "worktrees");
    const tree = join(worktrees, "sessions", "checkout", "tree");
    let looking!: () => void;
    const looked = new Promise<void>((resolve) => (looking = resolve));
    let go!: () => void;
    const gone = new Promise<void>((resolve) => (go = resolve));
    // Git is slow to answer the first look, while the board's calls come in.
    const runGit: RunGit = async (args, cwd, env) => {
      if (args[0] === "status" && cwd === tree) {
        looking();
        await gone;
      }
      return defaultRunGit(args, cwd, env);
    };
    const server = await runner({ homeDir: join(parent, "home") }, { runGit });
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, FROM_SERVER);
    const store = server.contexts()[1]!;
    const task = store.services.tasks.create({ title: "Theirs", projectId: store.services.projects.general().id });
    const repo = join(parent, "checkout");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "init");
    git(repo, "worktree", "add", "-q", "-b", "tree", tree);

    const removing = call(server, `${FLEET_STORES_PATH}/work1234`, FROM_SERVER, { method: "DELETE" });
    await looked;
    try {
      const agent = await call(server, `/b/work1234/api/tasks/${task.id}`);
      expect(agent.status).toBe(409);
      expect(((await agent.json()) as { error: { message: string } }).error.message).toMatch(/being removed/);
      const fromServer = await call(server, `/b/work1234${FLEET_STATUS_PATH}`, FROM_SERVER);
      expect(fromServer.status).toBe(409);
      // At the machine's one address too, by the task it names.
      const routed = await call(server, `/api/tasks/${task.id}`);
      expect(routed.status).toBe(409);
    } finally {
      go();
    }
    expect((await removing).status).toBe(204);
    expect(existsSync(join(parent, "home", "boards", "work1234"))).toBe(false);
  });

  it("opens the stores it has at its next start, and the others when one can't be opened", async () => {
    const first = await runner();
    const token = FROM_SERVER;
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
    const token = FROM_SERVER;
    server.ctx.services.settings.update({ machineName: "engine" });
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const store = server.contexts()[1]!;
    expect(store.services.settings.get().machineName).toBe("engine");
    server.ctx.services.settings.update({ machineName: "engine 2", t3Token: "secret" });
    expect(store.services.settings.get().machineName).toBe("engine 2");
    expect(store.services.settings.get().t3TokenSet).toBe(true);
    // One updater for the machine.
    expect(store.integrations.runnerHost.updater).toBe(server.ctx.integrations.runnerHost.updater);
    // One fetch gate for the machine: two boards' runs in one checkout fetch in turn, not at once.
    expect(store.integrations.runnerHost.repoGate).toBe(server.ctx.integrations.runnerHost.repoGate);
  });

  it("holds each board's Sail to the machine's limits for all of them", async () => {
    const server = await runner();
    const token = FROM_SERVER;
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const [first, second] = server.contexts().map((ctx) => ctx.services);
    const totals = { ...limitsOf(DEFAULT_SAIL_ENGINE), maxConcurrent: 2 };
    const at = new Date();
    // Without the machine's limits (a board that is the server's only one) a store goes by its own alone.
    expect(second!.sail.machineShare(at)).toBeNull();
    for (const ctx of server.contexts()) setTotals(ctx, totals);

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
    start(first!, "one");
    expect(second!.sail.machineShare(at)).toMatchObject({ active: 1, waiting: 0 });
    expect(agentsFull(second!, engine(second!), at)).toBe(false);
    // Both slots taken across the two: neither starts another, though each board's own limit has room.
    const two = start(second!, "two");
    expect(agentsFull(first!, engine(first!), at)).toBe(true);
    expect(agentsFull(second!, engine(second!), at)).toBe(true);

    // A slot free again: either board may take it.
    second!.sail.finish(two.id, { status: "succeeded", summary: "done" });
    expect(agentsFull(first!, engine(first!), at)).toBe(false);
    expect(agentsFull(second!, engine(second!), at)).toBe(false);
  });

  it("gives an agent's call at the machine's one address to the store of the board it names, and refuses an unclear one", async () => {
    const server = await runner();
    const token = FROM_SERVER;
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const [first, second] = server.contexts().map((ctx) => ctx.services);
    const mine = first!.tasks.create({ title: "Mine", projectId: first!.projects.general().id });
    const theirs = second!.tasks.create({ title: "Theirs", projectId: second!.projects.general().id });
    const only = second!.tasks.create({ title: "Only theirs", projectId: second!.projects.general().id });

    const tool = async (name: string, args: Record<string, unknown>, at = "") => {
      const res = await ownFetch(`${server.url}${at}/mcp`, {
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
    // Several calls in one message may each be for another board, so a batch is refused rather than given to the first.
    const batch = await ownFetch(`${server.url}/mcp`, {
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
    // The REST route of a task, as a script on the machine calls it: an id, or a number only one board has, is that
    // board's.
    const titleOf = async (ref: string) =>
      ((await (await ownFetch(`${server.url}/api/tasks/${encodeURIComponent(ref)}`)).json()) as { title: string })
        .title;
    expect(await titleOf(theirs.id)).toBe("Theirs");
    expect(await titleOf(mine.id)).toBe("Mine");
    expect(await titleOf(taskLabel(only))).toBe("Only theirs");
    expect((await ownFetch(`${server.url}/api/tasks/${encodeURIComponent(taskLabel(mine))}`)).status).toBe(409);
    // A reference that can't be decoded is the first store's to answer, not a crash at the door.
    expect((await ownFetch(`${server.url}/api/tasks/%E0%A4%A`)).status).toBeLessThan(500);
  });

  it("asks the guard before it looks for the board an agent's call names", async () => {
    const server = await runner({ token: "the-board-token" });
    const token = FROM_SERVER;
    await call(server, `/b/work1234${FLEET_STATUS_PATH}`, token);
    const [first, second] = server.contexts().map((ctx) => ctx.services);
    const mine = first!.tasks.create({ title: "Mine", projectId: first!.projects.general().id });
    second!.tasks.create({ title: "Theirs", projectId: second!.projects.general().id });

    const unclear = (headers: Record<string, string>, at = "") =>
      ownFetch(`${server.url}${at}/mcp`, {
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
    const rest = await ownFetch(`${server.url}/api/tasks/${encodeURIComponent(taskLabel(mine))}`);
    expect(rest.status).toBe(401);
    expect(await rest.text()).not.toContain(mine.id);
    // Nor whether the machine has a store of a board.
    expect((await ownFetch(`${server.url}/b/none5678/api/tasks/${mine.id}`)).status).toBe(401);
    // With it, the unclear call is refused with both ids, as before.
    const allowed = await unclear({ authorization: "Bearer the-board-token" });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain(mine.id);
  });
});
