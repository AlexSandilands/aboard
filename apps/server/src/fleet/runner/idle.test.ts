import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, FLEET_STATUS_PATH, FLEET_STORES_PATH } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import { withoutProcesses } from "../../test/harness.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { CONNECTION_PAIRING_ID } from "./outward.ts";
import { createRunnerStores, type StoreContext } from "./stores.ts";

// What a runner reads and starts by itself while nothing is going on, which is the computer's and so the same for one
// board as for several (docs/features/fleet.md#one-machine-many-boards). Counted, never timed: the same everywhere (#538).

const FROM_SERVER = {
  tokenId: CONNECTION_PAIRING_ID,
  board: { instanceId: "6f1c2a3e-1b2c-4d5e-8f90-123456789abc", name: "desk" },
  pairedAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
};
const ORIGIN = "http://127.0.0.1:3773";
const ENVIRONMENT = "19032d81-04ac-423c-a5b0-f71db3f71200";
const MINUTE = 60_000;

const cleanups: Array<() => void> = [];
const tidy = () => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
  vi.useRealTimers();
};
afterEach(() => {
  tidy();
  vi.restoreAllMocks();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const ok = { code: 0, stdout: "", stderr: "" };

/** A runner with a store for the board it knows its server by and for each of `boards`, and a count of what it does. */
async function machine(boards: string[]) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-idle-`));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const t3Home = join(home, "t3");
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  const runtime = { version: 1, pid: 1, host: "127.0.0.1", port: 3773, origin: ORIGIN, startedAt: "2026-12-27" };
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify(runtime));

  const did: Record<string, number> = {};
  const count = (what: string) => (did[what] = (did[what] ?? 0) + 1);
  /** T3 Code's threads, with the status of each. */
  const threads: Record<string, string> = {};
  const claudeDir = join(home, "claude");
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  /** Claude Code's own file of a session it runs, with its status. */
  const runSession = (pid: number, sessionId: string, status: "busy" | "idle") =>
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, status }));
  const base = serverConfig({ role: "runner", homeDir: join(home, "runner"), t3Home, pollers: true });
  const full = { ...base, sessionDirs: { ...base.sessionDirs, claudeDir } };
  mkdirSync(full.homeDir);
  const stores = createRunnerStores({
    config: full,
    app: (ctx) => createApp(ctx).fetch,
    overrides: withoutProcesses({
      log: { warn: () => {}, info: () => {} },
      fetch: async (url) => {
        if (url.endsWith("/.well-known/t3/environment")) {
          count("T3 Code discovery");
          return json({ environmentId: ENVIRONMENT, label: "desk" });
        }
        // A working thread's tokens, which this T3 Code keeps none of.
        if (!url.endsWith("/api/orchestration/shell")) return new Response("{}", { status: 404 });
        count("T3 Code shell");
        return json({
          projects: [],
          threads: Object.entries(threads).map(([id, status]) => ({
            id,
            projectId: "p1",
            title: id,
            status,
            latestRunId: "run-1",
            activeProviderThreadId: "pt-1",
            pendingRuntimeRequest: null,
            pendingBackgroundTasks: [],
          })),
        });
      },
      modelPricesFetch: () => {
        count("price list");
        return Promise.reject(new Error("no network"));
      },
      processProbe: {
        isAlive: () => true,
        startTimes: async () => null,
        descendsFrom: () => false,
        cwd: () => null,
        end: () => {},
        lockHolders: () => {
          count("session read");
          return new Map();
        },
      },
      providerProbes: {
        resolve: (command) => (command === "claude" ? "/usr/bin/claude" : null),
        version: async () => {
          count("CLI version");
          return "2.1.0";
        },
        claudeMcp: async () => {
          count("MCP server list");
          return "";
        },
        readFile: () => null,
        mtime: () => 1,
      },
      agentModelProbes: {
        resolve: (command) => (command === "claude" ? "/usr/bin/claude" : null),
        version: async () => "2.1.0",
        mtime: () => 1,
        claudeInit: () => {
          count("model list");
          return Promise.reject(new Error("no CLI"));
        },
      },
      runnerHost: {
        logins: {
          env: {},
          find: (command) => (["claude", "codex", "gh"].includes(command) ? `/usr/bin/${command}` : null),
          run: async () => {
            count("login check");
            return ok;
          },
        },
        readiness: {
          platform: "linux",
          shell: "/bin/sh",
          env: {},
          run: async () => {
            count("login shell");
            return { code: 0, stdout: "checked\n", stderr: "" };
          },
        },
      },
    }),
  });
  cleanups.push(() => stores.close());
  const call = (path: string, init?: RequestInit) =>
    stores.fetch(new Request(`http://127.0.0.1:4318${path}`, init), undefined, FROM_SERVER);
  /** As Cortex asks each of its boards' stores every half minute. */
  const askStatuses = () =>
    Promise.all(
      stores
        .contexts()
        .map((ctx) => call(`${ctx.runner!.boardId ? `/b/${ctx.runner!.boardId}` : ""}${FLEET_STATUS_PATH}`)),
    );
  /** Files are read for real, so what waits for one is let go on. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      if (gone % 30_000 === 0) await askStatuses();
      await settle();
    }
  };
  for (const id of boards) expect((await call(`/b/${id}${FLEET_STATUS_PATH}`)).status).toBe(200);
  stores.first.services.settings.update({
    t3Token: "token",
    providers: [{ id: "claude-code", enabled: true, cliPath: null }],
  });
  for (const ctx of stores.contexts()) {
    ctx.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  }
  stores.start();
  return {
    stores,
    did,
    threads,
    runSession,
    pass,
    call,
    storeOf: (id: string) => stores.contexts().find((c) => c.runner!.boardId === id)!,
  };
}

/** What a machine does in half an hour with nothing to do, once it has started, and what starting took. */
async function idle(boards: string[]) {
  const { did, pass } = await machine(boards);
  await pass(5 * MINUTE);
  const start = { ...did };
  await pass(30 * MINUTE);
  const after = Object.fromEntries(Object.entries(did).map(([what, n]) => [what, n - (start[what] ?? 0)]));
  tidy();
  return { start, after };
}

const taskIn = (ctx: StoreContext, title: string) =>
  ctx.services.tasks.create({ title, projectId: ctx.services.projects.general().id });

/** Links a T3 Code thread to a new task of the store's; the answer reads its status. */
const linkThread = (ctx: StoreContext, threadId: string, environmentId = ENVIRONMENT) => {
  const { id } = ctx.services.links.add(taskIn(ctx, threadId).id, { t3Thread: { environmentId, threadId } }, "test");
  return () => {
    const link = ctx.services.links.get(id);
    return link.kind === "t3_thread" ? link.snapshot?.status : undefined;
  };
};

describe("an idle runner", () => {
  it("does no more for three boards than for one, and little for that", async () => {
    const one = await idle([]);
    const three = await idle(["work1234", "play5678"]);
    expect(three.after).toEqual(one.after);

    // In half an hour. A limit goes up only for something a machine with nothing to do has to know sooner.
    const { after } = three;
    expect(after["T3 Code shell"]).toBeLessThanOrEqual(3);
    expect(after["T3 Code discovery"]).toBeLessThanOrEqual(30);
    // Three CLIs, each every five minutes at most while it works.
    expect(after["login check"]).toBeLessThanOrEqual(18);
    // This machine's says that something is missing, so it is asked every minute.
    expect(after["login shell"]).toBeLessThanOrEqual(30);
    expect(after).toMatchObject({ "CLI version": 0, "MCP server list": 0, "model list": 0 });
    expect(after).not.toHaveProperty("session read");

    // Starting, each CLI is asked once for all of the boards, and Cortex's price list is left to Cortex.
    const { start } = three;
    expect(start).toMatchObject({ "CLI version": 1, "MCP server list": 1, "model list": 1, "login check": 3 });
    expect(start["T3 Code shell"]).toBe(1);
    expect(start).not.toHaveProperty("price list");
  }, 60_000);

  it("follows the threads of every board with one read, and gives each board its own", async () => {
    const { did, threads, pass, storeOf } = await machine(["work1234", "play5678"]);
    Object.assign(threads, { "thread-work": "running", "thread-play": "completed", "thread-nobody": "failed" });
    const work = linkThread(storeOf("work1234"), "thread-work");
    const play = linkThread(storeOf("play5678"), "thread-play");
    await pass(MINUTE);
    expect([work(), play()]).toEqual(["working", "done"]);

    const told: string[] = [];
    storeOf("work1234").bus.subscribe((event) => told.push(`work ${event.type}`));
    storeOf("play5678").bus.subscribe((event) => told.push(`play ${event.type}`));
    const before = did["T3 Code shell"]!;
    threads["thread-play"] = "running";
    // The next poll is at most 20 s away, as it was with a poll of its own for each board.
    await pass(20_000);
    expect([work(), play()]).toEqual(["working", "working"]);
    expect(told.filter((line) => line.startsWith("work"))).toEqual([]);
    expect(told.length).toBeGreaterThan(0);
    expect(did["T3 Code shell"]! - before).toBe(1);
  }, 60_000);

  it("follows a board's threads from when it joins until it leaves, and the others' go on", async () => {
    const { stores, did, threads, pass, call, storeOf } = await machine(["work1234"]);
    Object.assign(threads, { "thread-work": "running", "thread-late": "running" });
    await pass(MINUTE);
    const quiet = did["T3 Code shell"]!;
    await pass(MINUTE);
    expect(did["T3 Code shell"]).toBe(quiet);

    expect((await call(`/b/late5678${FLEET_STATUS_PATH}`)).status).toBe(200);
    const late = linkThread(storeOf("late5678"), "thread-late");
    await pass(30_000);
    expect(late()).toBe("working");
    expect(did["T3 Code shell"]).toBeGreaterThan(quiet);

    // It leaves: with it go its polls, and nothing asks its closed database.
    const errors = vi.spyOn(console, "error");
    expect((await call(`${FLEET_STORES_PATH}/late5678`, { method: "DELETE" })).status).toBe(204);
    expect(stores.contexts()).toHaveLength(2);
    const left = did["T3 Code shell"]!;
    await pass(2 * MINUTE);
    expect(did["T3 Code shell"]).toBe(left);
    expect(errors).not.toHaveBeenCalled();

    const work = linkThread(storeOf("work1234"), "thread-work");
    await pass(30_000);
    expect(work()).toBe("working");
  }, 60_000);

  it("looks at once whether a new token works", async () => {
    const { stores, did, pass } = await machine(["work1234"]);
    await pass(MINUTE);
    const before = did["T3 Code shell"]!;
    stores.first.services.settings.update({ t3Token: "another" });
    await pass(20_000);
    expect(did["T3 Code shell"]).toBe(before + 1);
    stores.first.services.settings.update({ t3Token: null });
    await pass(15 * MINUTE);
    expect(did["T3 Code shell"]).toBe(before + 1);
  }, 60_000);

  it("keeps a thread of another T3 Code out of it", async () => {
    const { did, pass, storeOf } = await machine(["work1234"]);
    await pass(MINUTE);
    linkThread(storeOf("work1234"), "thread-1", "0a0a0a0a-0000-4000-8000-000000000000");
    const before = did["T3 Code shell"]!;
    await pass(2 * MINUTE);
    expect(did["T3 Code shell"]).toBe(before);
  }, 60_000);

  it("reads the linked sessions of every board at once, and gives each board its own", async () => {
    const { did, runSession, pass, storeOf } = await machine(["work1234", "play5678"]);
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const links = ["work1234", "play5678"].map((board, i) => {
      const ctx = storeOf(board);
      const link = (harness: "claude-code" | "antigravity") => {
        const agentSession = { harness, sessionId: ids[i]!, cwd: "/work" };
        return ctx.services.links.add(taskIn(ctx, board).id, { agentSession }, "test").id;
      };
      // The one tells the boards apart, the other's locks are what a read is counted by.
      return { ctx, claude: link("claude-code"), id: link("antigravity") };
    });
    const statuses = () =>
      links.map(({ ctx, claude }) => {
        const link = ctx.services.links.get(claude);
        return link.kind === "agent_session" ? link.snapshot?.status : undefined;
      });
    runSession(100, ids[0]!, "busy");
    runSession(200, ids[1]!, "idle");
    await pass(MINUTE);
    const before = did["session read"]!;
    await pass(MINUTE);
    const alone = did["session read"]! - before;
    expect(statuses()).toEqual(["busy", "idle"]);
    runSession(200, ids[1]!, "busy");
    await pass(20_000);
    expect(statuses()).toEqual(["busy", "busy"]);

    links[1]!.ctx.services.links.remove(links[1]!.id, "test");
    const again = did["session read"]!;
    await pass(MINUTE);
    expect(did["session read"]! - again).toBe(alone);
  }, 60_000);
});
