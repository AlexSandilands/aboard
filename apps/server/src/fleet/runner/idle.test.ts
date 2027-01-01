import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, FLEET_STATUS_PATH, FLEET_STORES_PATH, LinkStatusReply } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import { withoutProcesses } from "../../test/harness.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { CONNECTION_PAIRING_ID } from "./outward.ts";
import { createRunnerStores } from "./stores.ts";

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
  /** Runs before T3 Code answers: a slow one. */
  const slow = { answer: null as (() => Promise<void>) | null };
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
        await slow.answer?.();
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
      runGh: async (args) => {
        count(`gh ${args[0]}`);
        if (args[0] === "--version") return "gh version 2.96.0 (2026-10-01)";
        return JSON.stringify({
          hosts: { "github.com": [{ state: "success", active: true, host: "github.com", login: "me" }] },
        });
      },
      modelPricesFetch: () => {
        count("price list");
        return Promise.reject(new Error("no network"));
      },
      processProbe: {
        isAlive: () => true,
        startTimes: async () => null,
        about: async () => new Map(),
        cwd: async () => null,
        args: async () => null,
        end: () => {},
        lockHolders: async () => {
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
  /** As one of Cortex's boards asks how what is linked to its tasks is doing, over the machine's connection. */
  const askLinks = async (board: string, sessions: string[], threadIds: string[] = []) => {
    const body = {
      sessions: sessions.map((sessionId) => ({ harness: "claude-code", sessionId, cwd: "/work" })),
      threads: threadIds,
    };
    const res = await call(`/b/${board}/fleet/links/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    const reply = LinkStatusReply.parse(await res.json());
    return [...reply.sessions, ...reply.threads].map(({ snapshot }) => snapshot.status);
  };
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
    slow,
    askLinks,
    settle,
    runSession,
    pass,
    call,
    storeOf: (id: string) => stores.contexts().find((c) => c.runner!.boardId === id)!,
  };
}

// The links of tasks are Cortex's (ADR 0042), so its boards ask, over the machine's connection, how they are doing.
describe("an idle runner asked by Cortex's boards about their links", () => {
  const [WORK, PLAY] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];

  it("reads once for the boards that ask in different turns, one that joined late too, and gives each its own", async () => {
    const { stores, did, threads, runSession, askLinks, pass, settle, call } = await machine(["work1234"]);
    Object.assign(threads, { "thread-work": "running", "thread-play": "completed" });
    runSession(100, WORK, "busy");
    runSession(200, PLAY, "idle");
    await pass(MINUTE);
    expect((await call(`/b/play5678${FLEET_STATUS_PATH}`)).status).toBe(200);
    const before = did["T3 Code shell"]!;

    const work = askLinks("work1234", [WORK], ["thread-work"]);
    await vi.advanceTimersByTimeAsync(40);
    await settle();
    const play = askLinks("play5678", [PLAY], ["thread-play"]);
    // Changed after the first board asked: an answer is never older than the question.
    threads["thread-work"] = "failed";
    await vi.advanceTimersByTimeAsync(60);
    expect(await work).toEqual(["busy", "failed"]);
    expect(await play).toEqual(["idle", "done"]);
    expect(did["T3 Code shell"]! - before, "reads of T3 Code for both boards").toBe(1);

    // A question after that read is one of its own.
    threads["thread-play"] = "running";
    const later = askLinks("play5678", [PLAY], ["thread-play"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(await later).toEqual(["idle", "working"]);
    expect(did["T3 Code shell"]! - before).toBe(2);

    // A board that leaves takes its polls with it, and nothing asks its closed database.
    const errors = vi.spyOn(console, "error");
    expect((await call(`${FLEET_STORES_PATH}/play5678`, { method: "DELETE" })).status).toBe(204);
    expect(stores.contexts()).toHaveLength(2);
    await pass(2 * MINUTE);
    expect(errors).not.toHaveBeenCalled();
    expect(did["T3 Code shell"]! - before, "reads of T3 Code while no board asks").toBe(2);
  }, 60_000);
});
