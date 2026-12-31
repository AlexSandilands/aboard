import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHarness, AgentSessionRef, AgentSessionSnapshot, SailRun, TaskLink } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import {
  createAgentSessionsIntegration,
  createSessionStatusReader,
  FIRST_TURN_MS,
  isCodexAppServer,
  lockHoldersOf,
  parentPidOf,
  parseProcLocks,
  scanClaudeSessions,
  startedAtOf,
  systemProcessProbe,
  SESSION_INTERVAL_MS,
  SESSION_POLL_TIMEOUT_MS,
  sessionKey,
  shareSessionReads,
  START_TIME_TTL_MS,
  type AgentSessionServices,
  type LockHolders,
  type ProcessProbe,
} from "./agentSessions.ts";
import { createLockReads } from "./lockReads.ts";
import { shQuote, type LaunchSpec, type TerminalHost } from "../terminal.ts";

const A = "b76a4a91-3196-48df-a421-9a32d5ac9978";
const B = "709f26ed-ce2f-4449-b7eb-3bb01f89f268";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHome() {
  const root = mkdtempSync(join(tmpdir(), "sessions-"));
  dirs.push(root);
  const claudeDir = join(root, ".claude");
  const copilotDir = join(root, ".copilot");
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  mkdirSync(join(copilotDir, "session-state"), { recursive: true });
  const claudeFile = (pid: number, body: unknown) =>
    writeFileSync(
      join(claudeDir, "sessions", `${pid}.json`),
      typeof body === "string" ? body : JSON.stringify({ pid, ...(body as object) }),
    );
  const copilotLock = (id: string, pid: number) => {
    mkdirSync(join(copilotDir, "session-state", id), { recursive: true });
    writeFileSync(join(copilotDir, "session-state", id, `inuse.${pid}.lock`), String(pid));
  };
  const antigravityDir = join(root, ".gemini", "antigravity-cli");
  mkdirSync(join(antigravityDir, "presence"), { recursive: true });
  mkdirSync(join(antigravityDir, "conversations"), { recursive: true });
  /** agy's presence lock and conversation for `id`; the lock's path, for a probe to hold. */
  const antigravityConversation = (id: string): string => {
    writeFileSync(join(antigravityDir, "conversations", `${id}.db`), "");
    const lock = join(antigravityDir, "presence", `${id}.lock`);
    writeFileSync(lock, "");
    return lock;
  };
  const antigravityAppDir = join(root, ".gemini", "antigravity");
  mkdirSync(join(antigravityAppDir, "presence"), { recursive: true });
  mkdirSync(join(antigravityAppDir, "conversations"), { recursive: true });
  /** A conversation the Antigravity desktop app keeps, with its presence file; that file's path. */
  const antigravityAppConversation = (id: string): string => {
    writeFileSync(join(antigravityAppDir, "conversations", `${id}.db`), "");
    const lock = join(antigravityAppDir, "presence", `${id}.lock`);
    writeFileSync(lock, "");
    return lock;
  };
  const codexHome = join(root, ".codex");
  mkdirSync(join(codexHome, "thread-writer-locks"), { recursive: true });
  /** Codex's writer lock file for thread `id`; its path, for a probe to hold. */
  const codexThreadLock = (id: string): string => {
    const lock = join(codexHome, "thread-writer-locks", `${id}.lock`);
    writeFileSync(lock, "");
    return lock;
  };
  /** The session log of Codex thread `id`, with these lines. */
  const codexLog = (id: string, lines: string[]) => {
    const folder = join(codexHome, "sessions", "2026", "03", "04");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `rollout-2026-03-04T10-00-00-${id}.jsonl`), lines.map((l) => `${l}\n`).join(""));
  };
  return {
    root,
    dirs: { claudeDir, copilotDir, antigravityDir, antigravityAppDir, codexHome },
    claudeFile,
    copilotLock,
    antigravityConversation,
    antigravityAppConversation,
    codexThreadLock,
    codexLog,
  };
}

/** One line of a Codex session log, as codex-cli 0.180.0 writes it where a turn begins and ends. */
const turnEvent = (type: string, turnId: string) =>
  JSON.stringify({ timestamp: "2026-03-04T10:00:00.000Z", type: "event_msg", payload: { type, turn_id: turnId } });

/** The first line of a Codex thread's log, as codex-cli 0.180.0 writes it: a thread the user began, unless `own` differs. */
const threadMeta = (id: string, own: object = {}) =>
  JSON.stringify({
    timestamp: "2026-03-04T10:00:00.000Z",
    type: "session_meta",
    payload: { session_id: id, id, source: "cli", thread_source: "user", ...own },
  });
/** The same of a subagent that `parent` spawned, in the tree that began with `root`. */
const spawnedMeta = (id: string, parent: string, root = parent) =>
  threadMeta(id, {
    session_id: root,
    forked_from_id: parent,
    parent_thread_id: parent,
    source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } },
    thread_source: "subagent",
  });

/**
 * Pids in `alive` are running; `starts` gives their start times (absent: unknown to the probe); `locked` the files
 * locks are held on, by pid 1000 (null: the probe can't tell). No process descends from another.
 */
function fakeProbe(
  alive: number[],
  starts: Record<number, string> | null = null,
  locked: readonly string[] | null = null,
) {
  const calls: number[][] = [];
  const probe: ProcessProbe = {
    isAlive: (pid) => alive.includes(pid),
    startTimes: (pids) => {
      calls.push([...pids]);
      return Promise.resolve(starts ? new Map(Object.entries(starts).map(([k, v]) => [Number(k), v])) : null);
    },
    lockHolders: async () => heldBy(locked),
    about: async () => new Map(),
    cwd: async () => null,
    args: async () => null,
    end: () => {},
  };
  return { probe, calls };
}

/** Locks on these files, each held by pid 1000; null as it comes. */
const heldBy = (files: readonly string[] | null, pid = 1000): LockHolders | null =>
  files ? new Map(files.map((file) => [file, [pid]])) : null;

const ranBy =
  (cli: AgentHarness | null): ProcessProbe["about"] =>
  async (pids) =>
    new Map(pids.map((pid) => [pid, { underT3: false, startedAt: null, cli }]));

const claude = (sessionId: string, cwd = "C:\\Code"): AgentSessionRef => ({ harness: "claude-code", sessionId, cwd });
const copilot = (sessionId: string, cwd = "C:\\Code"): AgentSessionRef => ({ harness: "copilot-cli", sessionId, cwd });
const antigravity = (sessionId: string, cwd = "C:\\Code"): AgentSessionRef => ({
  harness: "antigravity",
  sessionId,
  cwd,
});
const codex = (sessionId: string, cwd = "C:\\Code"): AgentSessionRef => ({ harness: "codex", sessionId, cwd });
const C = "3f1e2d4c-5b6a-4789-8a0b-1c2d3e4f5a6b";

describe("Claude Code session status", () => {
  it("reads busy and idle from a live session's file, and whether it runs in an app", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "busy", entrypoint: "sdk-ts" });
    home.claudeFile(200, { sessionId: B, status: "idle", entrypoint: "cli" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100, 200]).probe });
    const out = await reader.read([claude(A), claude(B)]);
    expect(out.get(sessionKey(claude(A)))).toEqual({ status: "busy", inApp: true });
    expect(out.get(sessionKey(claude(B)))).toEqual({ status: "idle", inApp: false });
  });

  // What each program writes, as counted in real session files (Claude Code 2.1.358).
  it.each([
    ["t3-code", true],
    ["sdk-ts", true],
    ["sdk-cli", true],
    ["cli", false],
    ["claude-desktop", false],
    [undefined, false],
  ])("with the entrypoint %s, runs in an app: %s", async (entrypoint, inApp) => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "idle", kind: "interactive", entrypoint });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100]).probe });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))).toEqual({ status: "idle", inApp });
    // Only a session no app runs is the board's to end.
    expect(await reader.processes(claude(A))).toEqual({ pids: inApp ? [] : [100], inApp });
  });

  it("reads once for the boards that ask together, and gives each only the sessions it asked for", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "busy" });
    home.claudeFile(200, { sessionId: B, status: "idle" });
    const inner = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100, 200]).probe });
    const asked: number[] = [];
    const reader = shareSessionReads({
      ...inner,
      read: (refs) => {
        asked.push(refs.length);
        return inner.read(refs);
      },
    });
    const [work, play] = await Promise.all([reader.read([claude(A)]), reader.read([claude(A), claude(B)])]);
    expect(asked).toEqual([2]);
    expect([...work.keys()]).toEqual([sessionKey(claude(A))]);
    expect([...play.keys()]).toEqual([sessionKey(claude(A)), sessionKey(claude(B))]);
    // A later question gets a later answer.
    home.claudeFile(200, { sessionId: B, status: "busy" });
    expect((await reader.read([claude(B)])).get(sessionKey(claude(B)))?.status).toBe("busy");
  });

  it("says not running for a stale file whose pid is gone, or no file at all", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "busy" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([]).probe });
    const out = await reader.read([claude(A), claude(B)]);
    expect(out.get(sessionKey(claude(A)))?.status).toBe("not_running");
    expect(out.get(sessionKey(claude(B)))?.status).toBe("not_running");
  });

  it("ignores a file whose pid now belongs to another process", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "busy", procStart: "111" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100], { 100: "999" }).probe });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))?.status).toBe("not_running");
  });

  it("trusts a pid whose start time matches, or can't be read", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "idle", procStart: "111" });
    home.claudeFile(200, { sessionId: B, status: "idle", procStart: "222" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100, 200], { 100: "111" }).probe });
    const out = await reader.read([claude(A), claude(B)]);
    expect(out.get(sessionKey(claude(A)))?.status).toBe("idle");
    expect(out.get(sessionKey(claude(B)))?.status).toBe("idle");
  });

  it("reads start times once per pid until they go stale", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "idle", procStart: "111" });
    const { probe, calls } = fakeProbe([100], { 100: "111" });
    let now = 0;
    const reader = createSessionStatusReader({ dirs: home.dirs, probe, now: () => now });
    await reader.read([claude(A)]);
    await reader.read([claude(A)]);
    expect(calls).toEqual([[100]]);
    now += START_TIME_TTL_MS + 1;
    await reader.read([claude(A)]);
    expect(calls).toHaveLength(2);
  });

  it("doesn't take a reused pid for the session's when what it knew goes stale during the read", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "idle", procStart: "111" });
    const { probe } = fakeProbe([100, 200], { 100: "999", 200: "222" });
    let now = 0;
    const slow: ProcessProbe = {
      ...probe,
      startTimes: (pids) => {
        now += 3000;
        return probe.startTimes(pids);
      },
    };
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: slow, now: () => now });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))?.status).toBe("not_running");
    now += START_TIME_TTL_MS - 1000;
    home.claudeFile(200, { sessionId: B, status: "idle", procStart: "222" });
    const out = await reader.read([claude(A), claude(B)]);
    expect([A, B].map((id) => out.get(sessionKey(claude(id)))?.status)).toEqual(["not_running", "idle"]);
  });

  it("says unknown when a live process's file can't be parsed, since it may be ours", async () => {
    const home = tempHome();
    home.claudeFile(100, "{ not json");
    home.claudeFile(200, { sessionId: 42 });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100]).probe });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))?.status).toBe("unknown");
    // Once that process is gone, the broken file can't be anyone's.
    const later = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([]).probe });
    expect((await later.read([claude(A)])).get(sessionKey(claude(A)))?.status).toBe("not_running");
  });

  it("says unknown when the sessions folder is missing", async () => {
    const reader = createSessionStatusReader({
      dirs: {
        claudeDir: join(tmpdir(), "no-such-claude-dir"),
        copilotDir: "x",
        antigravityDir: "x",
        antigravityAppDir: "x",
        codexHome: "x",
      },
      probe: fakeProbe([1]).probe,
    });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))).toEqual({ status: "unknown", inApp: false });
  });

  it("reads a status Claude Code adds later as running", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A.toUpperCase(), status: "compacting" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100]).probe });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))?.status).toBe("running");
  });

  it("skips files that aren't <pid>.json", () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A });
    writeFileSync(join(home.dirs.claudeDir, "sessions", "100.abc.key"), "x");
    expect(scanClaudeSessions(home.dirs.claudeDir)).toEqual({
      sessions: [{ pid: 100, sessionId: A }],
      unreadable: [],
    });
  });
});

describe("Copilot CLI session status", () => {
  it("is running while a live process holds its lock", async () => {
    const home = tempHome();
    home.copilotLock(A, 300);
    home.copilotLock(B, 400);
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([300]).probe });
    const out = await reader.read([copilot(A), copilot(B)]);
    expect(out.get(sessionKey(copilot(A)))).toEqual({ status: "running", inApp: false });
    expect(out.get(sessionKey(copilot(B)))?.status).toBe("not_running");
  });

  it("is not running without a session folder, and unknown without session-state", async () => {
    const home = tempHome();
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([]).probe });
    expect((await reader.read([copilot(A)])).get(sessionKey(copilot(A)))?.status).toBe("not_running");
    rmSync(join(home.dirs.copilotDir, "session-state"), { recursive: true });
    expect((await reader.read([copilot(A)])).get(sessionKey(copilot(A)))?.status).toBe("unknown");
  });
});

describe("Antigravity session status", () => {
  it("is running while a lock is held on its presence file, which agy leaves behind when it exits", async () => {
    const home = tempHome();
    const lock = home.antigravityConversation(A);
    home.antigravityConversation(B);
    const running = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, [lock]).probe });
    const out = await running.read([antigravity(A), antigravity(B)]);
    expect(out.get(sessionKey(antigravity(A)))).toEqual({ status: "running", inApp: false });
    expect(out.get(sessionKey(antigravity(B)))?.status).toBe("not_running");
    // Never opened here: no presence file.
    expect((await running.read([antigravity(C)])).get(sessionKey(antigravity(C)))?.status).toBe("not_running");
  });

  it("says what an open conversation is doing from agy's files, and reads them only while the lock is held", async () => {
    const home = tempHome();
    const lock = home.antigravityConversation(A);
    home.antigravityConversation(B);
    const asked: string[] = [];
    const reader = createSessionStatusReader({
      dirs: home.dirs,
      probe: fakeProbe([], null, [lock]).probe,
      readAntigravity: (_dir, id) => {
        asked.push(id);
        return { status: "input", lastActivityAt: "2026-12-01T09:00:00.000Z" };
      },
    });
    const out = await reader.read([antigravity(A), antigravity(B)]);
    expect(out.get(sessionKey(antigravity(A)))).toEqual({
      status: "input",
      inApp: false,
      lastActivityAt: "2026-12-01T09:00:00.000Z",
    });
    expect(out.get(sessionKey(antigravity(B)))?.status).toBe("not_running");
    expect(asked).toEqual([A]);
    const unreadable = createSessionStatusReader({
      dirs: home.dirs,
      probe: fakeProbe([], null, [lock]).probe,
      readAntigravity: () => null,
    });
    expect((await unreadable.read([antigravity(A)])).get(sessionKey(antigravity(A)))?.status).toBe("running");
  });

  it("is unknown where locks can't be read, or agy keeps nothing where the board looks", async () => {
    const home = tempHome();
    home.antigravityConversation(A);
    const blind = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, null).probe });
    expect((await blind.read([antigravity(A)])).get(sessionKey(antigravity(A)))?.status).toBe("unknown");
    rmSync(join(home.dirs.antigravityDir, "presence"), { recursive: true });
    const elsewhere = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, []).probe });
    expect((await elsewhere.read([antigravity(A)])).get(sessionKey(antigravity(A)))?.status).toBe("unknown");
  });

  it("is unknown for a conversation the Antigravity app keeps, even with agy's presence folder there", async () => {
    const home = tempHome();
    const appLock = home.antigravityAppConversation(A);
    const cliLock = home.antigravityConversation(B);
    const reader = createSessionStatusReader({
      dirs: home.dirs,
      probe: fakeProbe([], null, [appLock, cliLock]).probe,
    });
    const out = await reader.read([antigravity(A), antigravity(B)]);
    expect(out.get(sessionKey(antigravity(A)))).toEqual({ status: "unknown", inApp: false });
    // agy's still reads from its lock.
    expect(out.get(sessionKey(antigravity(B)))?.status).toBe("running");
    // agy's copy wins over the app's: one it keeps is one it can say runs or not.
    home.antigravityConversation(A);
    const both = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, []).probe });
    expect((await both.read([antigravity(A)])).get(sessionKey(antigravity(A)))?.status).toBe("not_running");
  });

  it("reads the held locks once a poll, and not at all with no Antigravity session", async () => {
    const home = tempHome();
    const lockHolders = vi.fn<ProcessProbe["lockHolders"]>(async () => new Map());
    const probe = { ...fakeProbe([]).probe, lockHolders };
    const reader = createSessionStatusReader({ dirs: home.dirs, probe });
    await reader.read([copilot(A)]);
    expect(lockHolders).not.toHaveBeenCalled();
    await reader.read([antigravity(A), antigravity(B)]);
    expect(lockHolders).toHaveBeenCalledTimes(1);
    const file = (id: string) => ({
      path: join(home.dirs.antigravityDir, "presence", `${id}.lock`),
      command: "agy",
    });
    expect(lockHolders).toHaveBeenCalledWith([file(A), file(B)]);
  });

  it("reads the locks processes hold from /proc/locks, not those they wait for", () => {
    const text = [
      "1: POSIX  ADVISORY  WRITE 1543579 00:23:8768324 1073741825 1073741825",
      "2: FLOCK  ADVISORY  WRITE 2903 00:2a:13518174 0 EOF",
      "2: -> FLOCK  ADVISORY  WRITE 2904 00:2a:42 0 EOF",
      "3: OFDLCK ADVISORY  READ  -1 fd:01:77 0 EOF",
      "",
    ].join("\n");
    expect(parseProcLocks(text)).toEqual([
      { pid: 1543579, inode: 8768324 },
      { pid: 2903, inode: 13518174 },
      { pid: -1, inode: 77 },
    ]);
  });

  it("counts only the locks agy holds, so another program's lock on a same-numbered file elsewhere doesn't", () => {
    const names: Record<number, string> = { 10: "agy", 20: "postgres" };
    const nameOf = vi.fn<(pid: number) => string | null>((pid) => names[pid] ?? null);
    const locks = [
      { pid: 10, inode: 111 },
      { pid: 10, inode: 222 },
      { pid: 20, inode: 333 },
      { pid: 30, inode: 444 },
      { pid: -1, inode: 555 },
      { pid: 10, inode: 111 },
      { pid: 11, inode: 111 },
    ];
    names[11] = "agy";
    expect(lockHoldersOf(locks, "agy", nameOf)).toEqual(
      new Map([
        [111, [10, 11]],
        [222, [10]],
      ]),
    );
    // Each holder's name is read once.
    expect(nameOf).toHaveBeenCalledTimes(4);
  });
});

describe("a Claude Code session that two processes have", () => {
  it.each([
    [
      "t3-code idle, a terminal that waits on the user",
      [
        ["t3-code", "idle"],
        ["cli", "waiting"],
      ],
      "running",
      false,
    ],
    [
      "t3-code idle, a terminal at work",
      [
        ["t3-code", "idle"],
        ["cli", "busy"],
      ],
      "busy",
      false,
    ],
    [
      "both idle",
      [
        ["t3-code", "idle"],
        ["cli", "idle"],
      ],
      "idle",
      false,
    ],
    [
      "neither says what it does, one of them a terminal",
      [
        ["t3-code", "something new"],
        ["cli", "waiting"],
      ],
      "running",
      false,
    ],
  ] as const)("goes by the one not known to be idle: %s", async (_what, files, status, inApp) => {
    const home = tempHome();
    files.forEach(([entrypoint, says], i) => home.claudeFile(100 + i, { sessionId: A, status: says, entrypoint }));
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100, 101]).probe });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))).toEqual({ status, inApp });
  });
});

describe("Codex session status", () => {
  it("only says it is open when its last turn began before the process that has it now", async () => {
    const home = tempHome();
    const lock = home.codexThreadLock(A);
    home.codexLog(A, [turnEvent("task_started", "1")]);
    const statusFrom = async (startedAt: string | null) => {
      const probe = {
        ...fakeProbe([], null, [lock]).probe,
        about: async (pids: readonly number[]) =>
          new Map(
            pids.map((pid) => [
              pid,
              {
                underT3: false,
                startedAt: startedAt ? Date.parse(startedAt) : null,
                cli: "codex" as const,
              },
            ]),
          ),
      };
      const out = await createSessionStatusReader({ dirs: home.dirs, probe }).read([codex(A)]);
      return out.get(sessionKey(codex(A)))?.status;
    };
    expect(await statusFrom("2026-03-04T09:00:00Z")).toBe("busy");
    expect(await statusFrom("2026-03-05T09:00:00Z")).toBe("running");
    expect(await statusFrom(null)).toBe("busy");
  });

  it("is running while a codex process holds its thread's writer lock", async () => {
    const home = tempHome();
    const lock = home.codexThreadLock(A);
    home.codexThreadLock(B);
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, [lock]).probe });
    const out = await reader.read([codex(A), codex(B)]);
    expect(out.get(sessionKey(codex(A)))).toEqual({ status: "running", inApp: false });
    // The file without the lock: what `codex exec` and the app-server leave when they let the thread go.
    expect(out.get(sessionKey(codex(B)))?.status).toBe("not_running");
    // No file: never opened here, or the CLI deleted it on exit.
    expect((await reader.read([codex(C)])).get(sessionKey(codex(C)))?.status).toBe("not_running");
  });

  it("is unknown where locks can't be read, or Codex keeps no writer locks where the board looks", async () => {
    const home = tempHome();
    home.codexThreadLock(A);
    const blind = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, null).probe });
    expect((await blind.read([codex(A)])).get(sessionKey(codex(A)))?.status).toBe("unknown");
    rmSync(join(home.dirs.codexHome, "thread-writer-locks"), { recursive: true });
    const elsewhere = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, []).probe });
    expect((await elsewhere.read([codex(A)])).get(sessionKey(codex(A)))?.status).toBe("unknown");
  });

  it("reads codex's locks and agy's together, once a poll", async () => {
    const home = tempHome();
    const held = [home.codexThreadLock(A), home.antigravityConversation(B)];
    const free = [home.codexThreadLock(B), home.antigravityConversation(A)];
    const lockHolders = vi.fn<ProcessProbe["lockHolders"]>(async () => heldBy(held));
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: { ...fakeProbe([]).probe, lockHolders } });
    const out = await reader.read([codex(A), codex(B), antigravity(A), antigravity(B)]);
    expect(lockHolders).toHaveBeenCalledTimes(1);
    const asked = lockHolders.mock.calls[0]![0];
    expect(asked.map(({ path }) => path).sort()).toEqual([...held, ...free].sort());
    for (const { path, command } of asked) expect(command).toBe(path.includes("presence") ? "agy" : "codex");
    expect(out.get(sessionKey(codex(A)))?.status).toBe("running");
    expect(out.get(sessionKey(codex(B)))?.status).toBe("not_running");
    expect(out.get(sessionKey(antigravity(A)))?.status).toBe("not_running");
    expect(out.get(sessionKey(antigravity(B)))?.status).toBe("running");
  });

  it("is unknown, never not running, when the locks or the process behind one couldn't be read", async () => {
    const home = tempHome();
    const lock = home.codexThreadLock(A);
    home.antigravityConversation(B);
    const failing = async () => {
      throw new Error("lsof took longer than 5s");
    };
    const statuses = async (own: Partial<ProcessProbe>) => {
      const probe = { ...fakeProbe([], null, [lock]).probe, ...own };
      const reader = createSessionStatusReader({ dirs: home.dirs, probe });
      return [...(await reader.read([codex(A), antigravity(B)])).values()].map((s) => s.status);
    };
    expect(await statuses({ lockHolders: failing })).toEqual(["unknown", "unknown"]);
    // Codex is open, but whether in T3 Code can't be said.
    expect(await statuses({ about: failing })).toEqual(["unknown", "not_running"]);
  });

  it("is unknown when Codex's lock folder can't be listed or doesn't answer, and agy isn't", async () => {
    const home = tempHome();
    home.codexThreadLock(A);
    const agyLock = home.antigravityConversation(B);
    const warn = vi.fn<(line: string) => void>();
    let list: () => Promise<never> = () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    let answers = false;
    const bounded = createLockReads(50);
    const reader = createSessionStatusReader({
      dirs: home.dirs,
      probe: fakeProbe([], null, [agyLock]).probe,
      readAntigravity: () => null,
      readLocks: (read) => bounded(answers ? read : list),
      log: { warn },
    });
    const poll = async () => [...(await reader.read([codex(A), antigravity(B)])).values()].map((s) => s.status);
    expect(await poll()).toEqual(["unknown", "running"]);
    expect(warn).toHaveBeenLastCalledWith("[sessions] couldn't read Codex's lock files: EACCES");
    let giveUp!: (error: Error) => void;
    list = vi.fn<() => Promise<never>>(() => new Promise((_, reject) => (giveUp = reject)));
    expect(await poll()).toEqual(["unknown", "running"]);
    // The one that hangs is still out, so no other is started.
    expect(await poll()).toEqual(["unknown", "running"]);
    expect(list).toHaveBeenCalledTimes(1);
    giveUp(new Error("gone"));
    answers = true;
    await vi.waitFor(async () => expect(await poll()).toEqual(["not_running", "running"]));
  });

  it("logs why the locks couldn't be read once, and again after a read that worked", async () => {
    const home = tempHome();
    let error: string | null = null;
    const lockHolders = async () => {
      if (error) throw new Error(error);
      return new Map();
    };
    const warn = vi.fn<(line: string) => void>();
    const probe = { ...fakeProbe([]).probe, lockHolders };
    const reader = createSessionStatusReader({ dirs: home.dirs, probe, log: { warn } });
    const poll = async (next: string | null) => {
      error = next;
      await reader.read([codex(A)]);
      return warn.mock.calls.length;
    };
    expect(await poll("took too long")).toBe(1);
    expect(await poll("took too long")).toBe(1);
    expect(await poll("exited with 2")).toBe(2);
    expect(await poll(null)).toBe(2);
    expect(await poll("exited with 2")).toBe(3);
    expect(warn).toHaveBeenLastCalledWith("[sessions] couldn't read which sessions are open: exited with 2");
  });

  it("tells an app server by its arguments, and takes a doubtful one for a server", () => {
    const server = (...args: string[]) => isCodexAppServer(args);
    expect(server("/x/bin/codex", "app-server", "--listen", "unix://", "--managed-daemon")).toBe(true);
    // As macOS splits them.
    expect(server("/Volumes/my", "disk/codex", "-c", 'a=["b",', '"c"]', "app-server")).toBe(true);
    expect(server("codex", "Fix", "the", "app-server", "crash")).toBe(true);
    expect(server("codex", "Fix the app-server crash")).toBe(false);
    expect(server("codex", "resume", A)).toBe(false);
  });

  it("is running inside T3 Code when the lock's holder runs under T3 Code", async () => {
    const home = tempHome();
    const inT3 = home.codexThreadLock(A);
    const inTerminal = home.codexThreadLock(B);
    // T3 Code's own `codex app-server` (pid 2000) holds A; a terminal's codex (pid 1000) holds B.
    const lockHolders = async () =>
      new Map([
        [inT3, [2000]],
        [inTerminal, [1000]],
      ]);
    const about = vi.fn<ProcessProbe["about"]>(
      async (pids) => new Map(pids.map((pid) => [pid, { underT3: pid === 2000, startedAt: null, cli: "codex" }])),
    );
    const probe = { ...fakeProbe([]).probe, lockHolders, about };
    const out = await createSessionStatusReader({ dirs: home.dirs, probe }).read([codex(A), codex(B)]);
    expect(out.get(sessionKey(codex(A)))).toEqual({ status: "running", inApp: true });
    expect(out.get(sessionKey(codex(B)))).toEqual({ status: "running", inApp: false });
    expect(about).toHaveBeenCalledTimes(1);
  });

  it("says whether a held thread is in a turn, from the end of its log", async () => {
    const home = tempHome();
    const held = [A, B, C].map((id) => home.codexThreadLock(id));
    home.codexLog(A, [turnEvent("task_started", "1"), turnEvent("task_complete", "1"), turnEvent("task_started", "2")]);
    home.codexLog(B, [turnEvent("task_started", "1"), turnEvent("task_complete", "1")]);
    // Each in a process of its own, so none of them can be another's subagent.
    const lockHolders = async () => new Map(held.map((file, i) => [file, [1000 + i]]));
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: { ...fakeProbe([]).probe, lockHolders } });
    const out = await reader.read([codex(A), codex(B), codex(C)]);
    expect(out.get(sessionKey(codex(A)))).toEqual({ status: "busy", inApp: false });
    expect(out.get(sessionKey(codex(B)))).toEqual({ status: "idle", inApp: false });
    // C has no log to go by.
    expect(out.get(sessionKey(codex(C)))).toEqual({ status: "running", inApp: false });
  });

  describe("with another thread open in its process", () => {
    const D = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
    const started = turnEvent("task_started", "1");
    const ended = turnEvent("task_complete", "1");

    /** A's last turn has ended; what A reads as with these threads beside it, each with its log's lines or none. */
    const statusOfA = async (
      beside: Record<string, string[] | null>,
      { own = [threadMeta(A), started, ended], lockAge = 2 * FIRST_TURN_MS, before = (_home: string) => {} } = {},
    ) => {
      const home = tempHome();
      const held = [A, ...Object.keys(beside)].map((id) => home.codexThreadLock(id));
      home.codexLog(A, own);
      for (const [id, lines] of Object.entries(beside)) if (lines) home.codexLog(id, lines);
      before(home.dirs.codexHome);
      const { probe } = fakeProbe([], null, held);
      const now = () => Date.now() + lockAge;
      const out = await createSessionStatusReader({ dirs: home.dirs, probe, now }).read([codex(A)]);
      return out.get(sessionKey(codex(A)))?.status;
    };

    it.each<[string, Record<string, string[] | null>]>([
      ["one whose turn has ended, its own subagent or not", { [B]: [spawnedMeta(B, A), started, ended] }],
      ["one of the user's that works", { [B]: [threadMeta(B), started] }],
      [
        "another session's subagent that works",
        { [B]: [threadMeta(B), started, ended], [C]: [spawnedMeta(C, B), started] },
      ],
      ["one that hasn't had a turn, as the CLI opens beside its own", { [B]: null }],
      ["a fork of it that isn't attached", { [B]: [threadMeta(B, { forked_from_id: A }), started] }],
      ["one of the user's whose log says nothing of its turn", { [B]: [threadMeta(B)] }],
    ])("is idle beside %s", async (_what, beside) => {
      expect(await statusOfA(beside)).toBe("idle");
    });

    it.each<[string, Record<string, string[] | null>]>([
      ["its subagent works", { [B]: [spawnedMeta(B, A), started] }],
      [
        "its subagent works, by a log that copies its own first line",
        { [B]: [spawnedMeta(B, A), threadMeta(D), started] },
      ],
      [
        "its subagent's subagent works",
        { [B]: [spawnedMeta(B, A), started, ended], [C]: [spawnedMeta(C, B, A), started] },
      ],
      ["one that only names it as its parent works", { [B]: [threadMeta(B, { parent_thread_id: A }), started] }],
      ["a fork attached to it works", { [B]: [threadMeta(B, { forked_from_id: A, attached_thread: true }), started] }],
      ["a subagent that names no parent works", { [B]: [threadMeta(B, { thread_source: "subagent" }), started] }],
      [
        "a subagent of one that names no parent works",
        { [B]: [threadMeta(B, { thread_source: "subagent" }), started, ended], [C]: [spawnedMeta(C, B), started] },
      ],
      [
        "a subagent of a fork attached to it works",
        {
          [B]: [threadMeta(B, { forked_from_id: A, attached_thread: true }), started, ended],
          [C]: [spawnedMeta(C, B), started],
        },
      ],
      ["a subagent of one whose log isn't there works", { [C]: [spawnedMeta(C, B), started] }],
      ["one with a damaged first line works", { [B]: ['{"type":"session_meta", oops', started] }],
      [
        "one of its two neighbours is its subagent",
        { [B]: [threadMeta(B), started], [C]: [spawnedMeta(C, A), started] },
      ],
    ])("isn't idle while %s", async (_what, beside) => {
      expect(await statusOfA(beside)).toBe("running");
    });

    it("isn't idle beside one without a log that was only just opened: it may be a subagent about to start", async () => {
      expect(await statusOfA({ [B]: null }, { lockAge: 0 })).toBe("running");
      expect(await statusOfA({ [B]: null }, { lockAge: FIRST_TURN_MS / 2 })).toBe("running");
    });

    it("isn't idle beside one whose log may be somewhere that couldn't be read", async () => {
      const compressed = (codexHome: string) => {
        mkdirSync(join(codexHome, "archived_sessions"));
        writeFileSync(join(codexHome, "archived_sessions", `rollout-2026-03-04T10-00-00-${B}.jsonl.zst`), "");
      };
      expect(await statusOfA({ [B]: null }, { before: compressed })).toBe("running");
    });

    it("is no longer idle once the log of a thread it knew, or of one above it, can't be read", async () => {
      const works: Record<string, string[]>[] = [
        { [B]: [threadMeta(B), started] },
        { [B]: [threadMeta(B), started, ended], [C]: [spawnedMeta(C, B), started] },
      ];
      for (const beside of works) {
        const home = tempHome();
        const held = [A, ...Object.keys(beside)].map((id) => home.codexThreadLock(id));
        home.codexLog(A, [threadMeta(A), started, ended]);
        for (const [id, lines] of Object.entries(beside)) home.codexLog(id, lines);
        const { probe } = fakeProbe([], null, held);
        const reader = createSessionStatusReader({ dirs: home.dirs, probe });
        const poll = async () => (await reader.read([codex(A)])).get(sessionKey(codex(A)))?.status;
        expect(await poll()).toBe("idle");
        const log = join(home.dirs.codexHome, "sessions", "2026", "03", "04", `rollout-2026-03-04T10-00-00-${B}.jsonl`);
        renameSync(log, `${log}.zst`);
        expect(await poll()).toBe("running");
      }
    });

    it("isn't idle beside one that works when its own first line doesn't say who it is", async () => {
      expect(await statusOfA({ [B]: [threadMeta(B), started] }, { own: [started, ended] })).toBe("running");
      expect(await statusOfA({ [B]: null }, { own: [] })).toBe("running");
    });
  });

  it("goes by the lock alone once a killed Codex let it go, whatever its log ends with", async () => {
    const home = tempHome();
    home.codexThreadLock(A);
    home.codexLog(A, [turnEvent("task_started", "1")]);
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([], null, []).probe });
    expect((await reader.read([codex(A)])).get(sessionKey(codex(A)))?.status).toBe("not_running");
  });

  it("reads a process's parent from /proc/<pid>/stat, even with spaces and parentheses in its name", () => {
    expect(parentPidOf("4242 (codex) S 3046 4242 3046 0 -1 4194560")).toBe(3046);
    expect(parentPidOf("4242 (my (odd) name) R 17 4242 17 0")).toBe(17);
    expect(parentPidOf("garbage")).toBeNull();
  });

  it("reads when a process started from its ticks since the boot", () => {
    const stat = `4242 (my (odd) name) S ${Array.from({ length: 18 }, () => "1").join(" ")} 12345 0`;
    expect(startedAtOf(stat, "cpu 1 2\nbtime 1700000000\nprocesses 5\n")).toBe(1_700_000_123_450);
    expect(startedAtOf("garbage", "btime 1700000000\n")).toBeNull();
    expect(startedAtOf(stat, "")).toBeNull();
  });
});

describe.runIf(process.platform === "linux")("the real Linux probe", () => {
  it("finds the process that locks a file, its folder and its start, and nobody once it let go", async () => {
    const home = tempHome();
    const [held, free] = [home.codexThreadLock(A), home.codexThreadLock(B)];
    // `--no-fork` makes flock the program it runs, lock and all, and a holder counts by its name.
    const child = spawn("/usr/bin/flock", ["--no-fork", held, "sleep", "30"], { cwd: home.root, stdio: "ignore" });
    const files = [held, free].map((path) => ({ path, command: "sleep" }));
    try {
      await vi.waitFor(async () =>
        expect(await systemProcessProbe.lockHolders(files)).toEqual(new Map([[held, [child.pid]]])),
      );
      expect(await systemProcessProbe.lockHolders([{ path: held, command: "codex" }])).toEqual(new Map());
      expect(await systemProcessProbe.cwd(child.pid!)).toBe(home.root);
      expect(await systemProcessProbe.args(child.pid!)).toEqual(["sleep", "30"]);
      const about = (await systemProcessProbe.about([child.pid!])).get(child.pid!);
      expect(about).toMatchObject({ underT3: false, cli: null });
      expect(Math.abs(about!.startedAt! - Date.now())).toBeLessThan(60_000);
    } finally {
      child.kill("SIGKILL");
    }
    await vi.waitFor(async () => expect(await systemProcessProbe.lockHolders(files)).toEqual(new Map()));
  });
});

// ── Through the app ──────────────────────────────────────────────────────

const WT_SETTINGS = JSON.stringify({
  defaultProfile: "{bash}",
  profiles: { list: [{ guid: "{bash}", name: "Git Bash", commandline: "C:\\Git\\bin\\bash.exe" }] },
});

function appWith(opts: { alive?: number[]; host?: Partial<TerminalHost>; spawnError?: Error } = {}) {
  const home = tempHome();
  const spawned: LaunchSpec[] = [];
  /** The files a lock is held on: Antigravity's running sessions. */
  const locked: string[] = [];
  const host: TerminalHost = {
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Local" },
    readFile: (path) => (path.includes("Microsoft.WindowsTerminal_") ? WT_SETTINGS : null),
    which: (name) => (name === "wt.exe" ? "C:\\WindowsApps\\wt.exe" : null),
    ...opts.host,
  };
  // A terminal opens on the machine the session ran on, from its runner: Cortex has none (cortex.ts).
  const ctx = createTestHarness({
    role: "runner",
    integrations: {
      processProbe: { ...fakeProbe(opts.alive ?? []).probe, lockHolders: async () => heldBy(locked) },
      terminalHost: () => host,
      spawnTerminal: (spec) => {
        spawned.push(spec);
        return opts.spawnError ? Promise.reject(opts.spawnError) : Promise.resolve();
      },
    },
    sessionDirs: home.dirs,
  });
  const s = ctx.services;
  const project = s.projects.create({ title: "Alpha", workspaceRoot: home.root });
  const task = s.tasks.create({ projectId: project.id, title: "Work" });
  const link = (ref: AgentSessionRef) => s.links.add(task.id, { agentSession: ref }, "claude-code");
  const post = (id: string, json: unknown) => ctx.request(`/api/links/${id}/resume`, { method: "POST", json });
  return { ...ctx, home, spawned, locked, link, post, task };
}

describe("resuming a session", () => {
  it("opens a stopped session in Windows Terminal's default profile", async () => {
    const app = appWith();
    const l = app.link(claude(A, app.home.root));
    const res = await app.post(l.id, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      launched: true,
      // Quoted only where the temp path needs it: a Windows path does (backslashes), /tmp/... doesn't.
      command: `cd ${shQuote(app.home.root)} && claude --resume ${A}`,
      error: null,
    });
    expect(app.spawned).toEqual([
      {
        file: "wt.exe",
        args: [
          "-w",
          "0",
          "new-tab",
          "-p",
          "{bash}",
          "-d",
          app.home.root,
          "C:\\Git\\bin\\bash.exe",
          "-l",
          "-i",
          "-c",
          `claude --resume ${A}\\; exec bash`,
        ],
        cwd: app.home.root,
      },
    ]);
  });

  it("opens a new Windows Terminal window when the setting says so", async () => {
    const app = appWith();
    app.services.settings.update({ terminalOpenIn: "window" });
    const l = app.link(claude(A, app.home.root));
    expect((await app.post(l.id, {})).status).toBe(200);
    expect(app.spawned[0]?.args.slice(0, 2)).toEqual(["-w", "new"]);
  });

  it("refuses a running session with 409 and its status, unless forced", async () => {
    const app = appWith({ alive: [100] });
    app.home.claudeFile(100, { sessionId: A, status: "busy", entrypoint: "sdk-ts" });
    const l = app.link(claude(A, app.home.root));
    const res = await app.post(l.id, { mode: "resume" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "CONFLICT", details: { status: "busy", inApp: true } } });
    expect(app.spawned).toHaveLength(0);
    // The check also refreshed the card.
    expect(app.services.links.get(l.id)).toMatchObject({ snapshot: { status: "busy" } });

    expect((await app.post(l.id, { force: true })).status).toBe(200);
    expect(app.spawned).toHaveLength(1);
  });

  it("brings back the window of a running session the board started, instead of asking", async () => {
    const app = appWith({ alive: [100] });
    app.home.claudeFile(100, { sessionId: A, status: "busy" });
    const l = app.services.links.add(app.task.id, { agentSession: claude(A, app.home.root) }, "board", {
      window: "aboard-1",
    });
    const res = await app.post(l.id, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ launched: true, focused: true });
    expect(app.spawned).toEqual([
      { file: "wt.exe", args: ["-w", "aboard-1", "focus-tab", "-t", "0"], cwd: app.home.root },
    ]);
    // An agent relinking it from another folder keeps the window.
    app.services.links.add(app.task.id, { agentSession: claude(A, "C:\\Other") }, "claude-code");
    expect(app.services.links.get(l.id)).toMatchObject({ window: "aboard-1", ref: { cwd: "C:\\Other" } });
  });

  it("resumes a stopped board-started session into its window, and forgets the window when it opens elsewhere", async () => {
    const app = appWith();
    const l = app.services.links.add(app.task.id, { agentSession: claude(A, app.home.root) }, "board", {
      window: "aboard-1",
    });
    expect((await app.post(l.id, {})).status).toBe(200);
    expect(app.spawned[0]!.args.slice(0, 3)).toEqual(["-w", "aboard-1", "new-tab"]);
    // A fork is a new session: it opens where the setting says, and the link keeps its window.
    expect((await app.post(l.id, { mode: "fork" })).status).toBe(200);
    expect(app.spawned[1]!.args.slice(0, 2)).toEqual(["-w", "0"]);
    expect(app.services.links.get(l.id)).toMatchObject({ window: "aboard-1" });

    app.services.settings.update({ terminal: { kind: "cmd" } });
    expect((await app.post(l.id, {})).status).toBe(200);
    expect(app.services.links.get(l.id)).not.toHaveProperty("window");
  });

  it("still asks about a board-started session when the terminal can't bring windows back", async () => {
    const app = appWith({ alive: [100] });
    app.services.settings.update({ terminal: { kind: "cmd" } });
    app.home.claudeFile(100, { sessionId: A, status: "busy" });
    const l = app.services.links.add(app.task.id, { agentSession: claude(A, app.home.root) }, "board", {
      window: "aboard-1",
    });
    expect((await app.post(l.id, {})).status).toBe(409);
    expect(app.spawned).toHaveLength(0);
  });

  it("forks a running Claude session without forcing", async () => {
    const app = appWith({ alive: [100] });
    app.home.claudeFile(100, { sessionId: A, status: "idle" });
    const l = app.link(claude(A, app.home.root));
    expect((await app.post(l.id, { mode: "fork" })).status).toBe(200);
    expect(app.spawned[0]!.args.at(-1)).toBe(`claude --resume ${A} --fork-session\\; exec bash`);
  });

  it("can't fork a Copilot session", async () => {
    const app = appWith();
    const l = app.link(copilot(A, app.home.root));
    const res = await app.post(l.id, { mode: "fork" });
    expect(res.status).toBe(400);
    expect(app.spawned).toHaveLength(0);
  });

  it("resumes an Antigravity conversation with --conversation, and refuses a running one", async () => {
    const app = appWith();
    const lock = app.home.antigravityConversation(A);
    const l = app.link(antigravity(A, app.home.root));
    expect((await app.post(l.id, {})).status).toBe(200);
    expect(app.spawned[0]!.args.at(-1)).toBe(`agy --conversation ${A}\\; exec bash`);
    expect((await app.post(l.id, { mode: "fork" })).status).toBe(400);

    app.locked.push(lock);
    const res = await app.post(l.id, {});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { details: { status: "running", inApp: false } } });
    expect(app.spawned).toHaveLength(1);
  });

  it("refuses an Antigravity conversation agy doesn't keep here, as one T3 Code ran in its own folder", async () => {
    const app = appWith();
    const l = app.link(antigravity(A, app.home.root));
    const res = await app.post(l.id, {});
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /agy can't reopen this Antigravity conversation.*T3 Code/,
    );
    expect(app.spawned).toHaveLength(0);
  });

  it("refuses an Antigravity conversation the Antigravity app keeps, saying to open it there", async () => {
    const app = appWith();
    app.home.antigravityAppConversation(A);
    const l = app.link(antigravity(A, app.home.root));
    const res = await app.post(l.id, {});
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /ran in the Antigravity app\. Open it in the Antigravity app/,
    );
    expect(app.spawned).toHaveLength(0);
  });

  it("refuses a session whose folder is gone", async () => {
    const app = appWith();
    const l = app.link(claude(A, join(app.home.root, "deleted")));
    const res = await app.post(l.id, {});
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/no longer exists/);
  });

  it("returns the command to copy when the terminal won't start", async () => {
    const app = appWith({ spawnError: new Error("spawn wt.exe ENOENT") });
    const l = app.link(claude(A, app.home.root));
    const body = (await (await app.post(l.id, {})).json()) as { launched: boolean; command: string; error: string };
    expect(body.launched).toBe(false);
    expect(body.command).toContain(`claude --resume ${A}`);
    expect(body.error).toMatch(/Couldn't start Windows Terminal \(Git Bash\): spawn wt.exe ENOENT/);
  });

  it("resumes with the CLI path set in Settings, in the command and the launch", async () => {
    const app = appWith();
    app.services.settings.update({
      providers: [{ id: "claude-code", enabled: true, cliPath: "/opt/claude/bin/claude" }],
    });
    const l = app.link(claude(A, app.home.root));
    const res = await app.post(l.id, {});
    expect((await res.json()) as { command: string }).toMatchObject({
      command: `cd ${shQuote(app.home.root)} && /opt/claude/bin/claude --resume ${A}`,
    });
    expect(app.spawned[0]?.args.at(-1)).toBe(`/opt/claude/bin/claude --resume ${A}\\; exec bash`);
    const copy = await app.request(`/api/links/${l.id}/resume-command`);
    expect(((await copy.json()) as { command: string }).command).toContain(`/opt/claude/bin/claude --resume ${A}`);
  });

  it("won't start a configured CLI with spaces in its path in Command Prompt", async () => {
    const app = appWith();
    app.services.settings.update({
      terminal: { kind: "cmd" },
      providers: [{ id: "claude-code", enabled: true, cliPath: "C:\\Program Files\\Claude\\claude.exe" }],
    });
    const l = app.link(claude(A, app.home.root));
    const body = (await (await app.post(l.id, {})).json()) as { launched: boolean; error: string };
    expect(body.launched).toBe(false);
    expect(body.error).toMatch(/Command Prompt can't start a CLI whose path has spaces/);
    expect(app.spawned).toHaveLength(0);
  });

  it("refuses links that aren't agent sessions", async () => {
    const app = appWith();
    const l = app.services.links.add(app.task.id, { value: "https://example.com" }, "u");
    expect((await app.post(l.id, {})).status).toBe(400);
  });

  it("gives the copy command for the terminal's shell", async () => {
    const app = appWith({ host: { which: () => null } });
    const l = app.link(copilot(A, "C:\\My Code"));
    const res = await app.request(`/api/links/${l.id}/resume-command`);
    expect(await res.json()).toEqual({ command: `cd /d "C:\\My Code" && copilot --resume=${A}`, cwd: "C:\\My Code" });
  });
});

describe("a Sail session through the services", () => {
  it("is working while its run goes, then finished with when it ended, read from the stored run", async () => {
    const app = appWith();
    const s = app.services;
    const run = s.sail.record({
      automation: "test",
      candidate: { dedupeKey: "k", summary: "go", taskId: app.task.id, projectId: app.task.projectId },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    s.sail.update(run.id, { runner: "headless", sessionId: A });
    const l = app.link(claude(A, app.home.root));
    expect(s.sail.runForSession(B, "claude-code")).toBeNull();

    await app.integrations.refreshLink(l.id);
    expect(s.links.get(l.id)).toMatchObject({ snapshot: { status: "busy", inApp: false } });

    const finished = s.sail.finish(run.id, {});
    await app.integrations.refreshLink(l.id);
    expect(s.links.get(l.id)).toMatchObject({ snapshot: { status: "finished", endedAt: finished.finishedAt } });
  });
});

describe("GET /api/terminal", () => {
  it("describes auto, the profiles and what the setting would run", async () => {
    const app = appWith();
    const info = await (await app.request("/api/terminal")).json();
    expect(info).toMatchObject({
      platform: "win32",
      autoLabel: "Windows Terminal (Git Bash)",
      profiles: [{ guid: "{bash}", name: "Git Bash", shell: "bash" }],
      defaultProfile: "{bash}",
      error: null,
    });
    expect((info as { preview: string }).preview).toMatch(
      /^wt\.exe -w 0 new-tab -p \{bash\} -d .* -c "claude --resume /,
    );
  });

  it("reports a setting that can't run here", async () => {
    const app = appWith({ host: { platform: "linux", which: () => null } });
    app.services.settings.update({ terminal: { kind: "cmd" } });
    const info = (await (await app.request("/api/terminal")).json()) as { preview: unknown; error: string };
    expect(info.preview).toBeNull();
    expect(info.error).toMatch(/only available on Windows/);
  });
});

describe("Claude Code session titles", () => {
  const writeTranscript = (home: ReturnType<typeof tempHome>, id: string, cwd: string, body: object[]) => {
    const folder = join(home.dirs.claudeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.jsonl`), body.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  };

  it("shows the title of a session that has ended, from its transcript", async () => {
    const home = tempHome();
    writeTranscript(home, A, "/w/app", [{ type: "ai-title", aiTitle: "Name the sessions" }]);
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([]).probe });
    const out = await reader.read([claude(A, "/w/app"), claude(B, "/w/app")]);
    expect(out.get(sessionKey(claude(A)))).toEqual({ status: "not_running", inApp: false, title: "Name the sessions" });
    // No transcript: no title, and the snapshot is what it always was.
    expect(out.get(sessionKey(claude(B)))).toEqual({ status: "not_running", inApp: false });
  });

  it("prefers a live session's own name, but not one Claude only derived from the folder", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "busy", name: "Sail · Fix PRs", nameSource: "flag" });
    home.claudeFile(200, { sessionId: B, status: "idle", name: "app-12", nameSource: "derived" });
    writeTranscript(home, A, "/w/app", [{ type: "ai-title", aiTitle: "Generated" }]);
    writeTranscript(home, B, "/w/app", [{ type: "ai-title", aiTitle: "Generated for B" }]);
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100, 200]).probe });
    const out = await reader.read([claude(A, "/w/app"), claude(B, "/w/app")]);
    expect(out.get(sessionKey(claude(A)))).toEqual({ status: "busy", inApp: false, title: "Sail · Fix PRs" });
    expect(out.get(sessionKey(claude(B)))).toEqual({ status: "idle", inApp: false, title: "Generated for B" });
  });

  it("tidies a live name the way it does a transcript title", async () => {
    const home = tempHome();
    const name = `  Two
 lines ${"x".repeat(300)}`;
    home.claudeFile(100, { sessionId: A, status: "busy", name, nameSource: "flag" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100]).probe });
    const title = (await reader.read([claude(A)])).get(sessionKey(claude(A)))?.title ?? "";
    expect(title).toHaveLength(120);
    expect(title.startsWith("Two lines xxx")).toBe(true);
  });

  it("still finds a title when the sessions folder can't be read", async () => {
    const home = tempHome();
    rmSync(join(home.dirs.claudeDir, "sessions"), { recursive: true });
    writeTranscript(home, A, "/w/app", [{ type: "custom-title", customTitle: "Reviewing #7" }]);
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([]).probe });
    const out = await reader.read([claude(A, "/w/app")]);
    expect(out.get(sessionKey(claude(A)))).toEqual({ status: "unknown", inApp: false, title: "Reviewing #7" });
  });
});

describe("the background poll", () => {
  /** An integration over a fake link store and run table, so the poll can be driven without the app. */
  function pollWith(
    home: ReturnType<typeof tempHome>,
    opts: { alive?: number[]; probe?: ProcessProbe; bus?: { size: number } } = {},
  ) {
    const links: TaskLink[] = [];
    const stored = new Map<string, AgentSessionSnapshot>();
    const runs = new Map<string, Pick<SailRun, "status" | "finishedAt" | "updatedAt"> & { runner?: string }>();
    const warnings: string[] = [];
    let listError: Error | null = null;
    const integration = createAgentSessionsIntegration({
      services: () =>
        ({
          links: {
            listByKind: () => {
              if (listError) throw listError;
              return links;
            },
            setSnapshot: (id: string, snapshot: AgentSessionSnapshot) => void stored.set(id, snapshot),
            get: (id: string) => links.find((l) => l.id === id)!,
          },
          settings: { get: () => ({}) },
          sail: { runForSession: (id: string) => runs.get(id) ?? null },
        }) as unknown as AgentSessionServices,
      bus: opts.bus ?? { size: 1 },
      dirs: home.dirs,
      userHome: home.root,
      probe: opts.probe ?? fakeProbe(opts.alive ?? []).probe,
      log: { warn: (m: string) => void warnings.push(m), error: () => {} } as never,
    });
    const add = (ref: AgentSessionRef) => {
      const link = { id: `link-${links.length}`, kind: "agent_session", ref } as unknown as TaskLink;
      links.push(link);
      return link;
    };
    return { integration, add, stored, runs, warnings, failListing: (e: Error | null) => (listError = e) };
  }

  describe("ending a session", () => {
    const probeOf = (alive: number[], own: Partial<ProcessProbe> = {}) => {
      const ended: Array<[number, boolean]> = [];
      const probe: ProcessProbe = {
        ...fakeProbe(alive).probe,
        end: (pid, force) => {
          ended.push([pid, force]);
          alive.splice(alive.indexOf(pid), 1);
        },
        ...own,
      };
      return { probe, ended };
    };
    const endOf = (integration: ReturnType<typeof pollWith>["integration"], link: TaskLink) =>
      integration.end(link as Extract<TaskLink, { kind: "agent_session" }>);

    it("asks a CLI's process to end, and leaves one an app runs", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "busy", entrypoint: "cli" });
      home.claudeFile(200, { sessionId: B, status: "busy", entrypoint: "sdk-ts" });
      const { probe, ended } = probeOf([100, 200]);
      const { integration, add } = pollWith(home, { probe });
      expect(await endOf(integration, add(claude(A)))).toBe("stopped");
      expect(await endOf(integration, add(claude(B)))).toBe("in_app");
      expect(await endOf(integration, add(claude(A)))).toBe("not_running");
      expect(ended).toEqual([[100, false]]);
    });

    it("ends a Codex process only when it runs in the session's folder", async () => {
      const home = tempHome();
      const lock = home.codexThreadLock(C);
      const folder = join(home.root, "wt");
      mkdirSync(folder);
      const at = (cwd: string | null) =>
        probeOf([1000], {
          lockHolders: async () => heldBy([lock]),
          cwd: async () => cwd,
          args: async () => ["codex", "resume", C],
          about: ranBy("codex"),
        });
      // An app server that has the thread open runs elsewhere, and where nothing says it stays.
      for (const cwd of [home.root, null]) {
        const { probe, ended } = at(cwd);
        const { integration, add } = pollWith(home, { probe });
        expect(await endOf(integration, add(codex(C, folder)))).toBe("in_app");
        expect(ended).toEqual([]);
      }
      const { probe, ended } = at(folder);
      const { integration, add } = pollWith(home, { probe });
      expect(await endOf(integration, add(codex(C, folder)))).toBe("stopped");
      expect(ended).toEqual([[1000, false]]);
    });

    it("leaves another program that has the lock file open in the session's folder", async () => {
      const home = tempHome();
      const locks = [home.codexThreadLock(C), home.antigravityConversation(B)];
      const endWith = async (cli: AgentHarness | null, ref: AgentSessionRef) => {
        const { probe, ended } = probeOf([1000], {
          lockHolders: async () => heldBy(locks),
          cwd: async () => home.root,
          args: async () => ["codex"],
          about: ranBy(cli),
        });
        const { integration, add } = pollWith(home, { probe });
        return [await endOf(integration, add(ref)), ended.length];
      };
      for (const ref of [codex(C, home.root), antigravity(B, home.root)]) {
        expect(await endWith(null, ref)).toEqual(["in_app", 0]);
        expect(await endWith(ref.harness, ref)).toEqual(["stopped", 1]);
      }
    });

    it("leaves Codex's own service, even one that runs in the session's folder", async () => {
      const home = tempHome();
      const lock = home.codexThreadLock(C);
      // Started by a CLI in this folder, whose own thread it runs beside everyone else's.
      for (const args of [["/x/bin/codex", "app-server", "--listen", "unix://", "--managed-daemon"], null]) {
        const { probe, ended } = probeOf([1000], {
          lockHolders: async () => heldBy([lock]),
          cwd: async () => home.root,
          args: async () => args,
          about: ranBy("codex"),
        });
        const { integration, add } = pollWith(home, { probe });
        expect(await endOf(integration, add(codex(C, home.root)))).toBe("in_app");
        expect(ended).toEqual([]);
      }
    });

    it("never calls a session not running, or ends it, when who has it open couldn't be read", async () => {
      const home = tempHome();
      const lock = home.codexThreadLock(C);
      const failing = async () => {
        throw new Error("lsof took longer than 5s");
      };
      for (const own of [{ lockHolders: failing }, { about: failing }, { args: failing }, { cwd: failing }]) {
        const { probe, ended } = probeOf([1000], {
          lockHolders: async () => heldBy([lock]),
          cwd: async () => home.root,
          args: async () => ["codex"],
          about: ranBy("codex"),
          ...own,
        });
        const { integration, add } = pollWith(home, { probe });
        await expect(endOf(integration, add(codex(C, home.root)))).rejects.toThrow("lsof took longer");
        expect(ended).toEqual([]);
      }
    });

    it("kills one that won't end when asked", async () => {
      vi.useFakeTimers();
      try {
        const home = tempHome();
        home.copilotLock(C, 300);
        const alive = [300];
        const forced: boolean[] = [];
        const probe: ProcessProbe = {
          ...fakeProbe(alive).probe,
          end: (_pid, force) => {
            forced.push(force);
            if (force) alive.length = 0;
          },
        };
        const { integration, add } = pollWith(home, { probe });
        const ending = endOf(integration, add(copilot(C)));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await ending).toBe("stopped");
        expect(forced).toEqual([false, true]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("still polls after a poll that failed", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "idle" });
    const { integration, add, stored, warnings, failListing } = pollWith(home, { alive: [100] });
    const link = add(claude(A));
    failListing(new Error("database is locked"));
    await integration.pollLive();
    expect(warnings).toEqual(["[sessions] poll failed: database is locked"]);
    failListing(null);
    await integration.pollLive();
    expect(stored.get(link.id)?.status).toBe("idle");
  });

  describe("on its timer", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("updates stored statuses every interval while a browser is connected", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "busy" });
      const { integration, add, stored } = pollWith(home, { alive: [100] });
      const link = add(claude(A));
      integration.start();
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS);
      expect(stored.get(link.id)?.status).toBe("busy");
      home.claudeFile(100, { sessionId: A, status: "idle" });
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS);
      expect(stored.get(link.id)?.status).toBe("idle");
      integration.stop();
    });

    it("keeps polling when the first tick found no links", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "busy" });
      const { integration, add, stored } = pollWith(home, { alive: [100] });
      integration.start();
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS);
      const link = add(claude(A));
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS);
      expect(stored.get(link.id)?.status).toBe("busy");
      integration.stop();
    });

    it("does nothing without a connected browser", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "busy" });
      const { integration, add, stored } = pollWith(home, { alive: [100], bus: { size: 0 } });
      add(claude(A));
      integration.start();
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS * 2);
      expect(stored.size).toBe(0);
      integration.stop();
    });

    it("gives up on a read that hangs, so the next poll still runs", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "idle", procStart: "111" });
      let hang = true;
      const probe: ProcessProbe = {
        isAlive: () => true,
        startTimes: () => (hang ? new Promise(() => {}) : Promise.resolve(new Map([[100, "111"]]))),
        lockHolders: async () => null,
        about: async () => new Map(),
        cwd: async () => null,
        args: async () => null,
        end: () => {},
      };
      const { integration, add, stored, warnings } = pollWith(home, { probe });
      const link = add(claude(A));
      integration.start();
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(SESSION_POLL_TIMEOUT_MS);
      expect(warnings.some((w) => w.includes("timed out"))).toBe(true);
      expect(stored.size).toBe(0);
      hang = false;
      await vi.advanceTimersByTimeAsync(SESSION_INTERVAL_MS);
      expect(stored.get(link.id)?.status).toBe("idle");
      integration.stop();
    });
  });

  describe("a session Sail ran", () => {
    const run = (status: SailRun["status"], finishedAt: string | null = null) => ({
      status,
      finishedAt,
      updatedAt: "2026-10-17T10:00:00.000Z",
    });

    it("is working while its run is queued or going, without reading the harness's files", async () => {
      const home = tempHome();
      const { integration, add, stored, runs } = pollWith(home);
      const link = add(claude(A));
      for (const status of ["queued", "running"] as const) {
        runs.set(A, run(status));
        await integration.pollLive();
        expect(stored.get(link.id)).toEqual({ status: "busy", inApp: false });
        stored.clear();
      }
    });

    it("reads a terminal run's session from its files: the run ended once the terminal opened", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "busy", entrypoint: "cli" });
      const { integration, add, stored, runs } = pollWith(home);
      const link = add(claude(A));
      runs.set(A, { ...run("succeeded", "2026-10-17T10:05:00.000Z"), runner: "terminal" });
      await integration.pollLive();
      // The terminal was closed: not "finished", which would say the run's agent did its work.
      expect(stored.get(link.id)?.status).toBe("not_running");
    });

    it("is finished or failed, with when, once its run ended", async () => {
      const home = tempHome();
      const { integration, add, stored, runs } = pollWith(home);
      const link = add(claude(A));
      runs.set(A, run("succeeded", "2026-10-17T10:05:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "finished", inApp: false, endedAt: "2026-10-17T10:05:00.000Z" });
      runs.set(A, run("failed", "2026-10-17T10:06:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "failed", inApp: false, endedAt: "2026-10-17T10:06:00.000Z" });
    });

    it("keeps the title Claude Code gave it, for a link with no label, when the run's state replaces the status", async () => {
      const home = tempHome();
      const folder = join(home.dirs.claudeDir, "projects", "some-folder");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, `${A}.jsonl`),
        `${JSON.stringify({ type: "ai-title", aiTitle: "Fix the build" })}
`,
      );
      const { integration, add, stored, runs } = pollWith(home);
      const link = add(claude(A));
      // While the run goes the harness's files aren't read, so there is no title yet.
      runs.set(A, run("running"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "busy", inApp: false });
      runs.set(A, run("succeeded", "2026-10-17T10:05:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({
        status: "finished",
        inApp: false,
        endedAt: "2026-10-17T10:05:00.000Z",
        title: "Fix the build",
      });
    });

    it("shows the live status again when someone resumes the session after it ended", async () => {
      const home = tempHome();
      home.claudeFile(100, { sessionId: A, status: "busy", entrypoint: "cli" });
      const { integration, add, stored, runs } = pollWith(home, { alive: [100] });
      const link = add(claude(A));
      runs.set(A, run("succeeded", "2026-10-17T10:05:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "busy", inApp: false });
    });

    // An Antigravity edit run drives `agy acp`, which keeps no presence lock (agy 1.5.24) and whose summary flips
    // between running and idle all through a turn (idle while a shell command runs), so only the run can say it works.
    it("is working all through an Antigravity run without reading agy's lock or files", async () => {
      const home = tempHome();
      const lock = home.antigravityConversation(A);
      const lockHolders = vi.fn<ProcessProbe["lockHolders"]>(async () => heldBy([lock]));
      const { integration, add, stored, runs } = pollWith(home, { probe: { ...fakeProbe([]).probe, lockHolders } });
      const link = add(antigravity(A));
      for (const status of ["queued", "running"] as const) {
        runs.set(A, run(status));
        await integration.pollLive();
        expect(stored.get(link.id)).toEqual({ status: "busy", inApp: false });
      }
      expect(lockHolders).not.toHaveBeenCalled();
    });

    it("is finished or failed once an Antigravity run ended, however it stopped", async () => {
      const home = tempHome();
      // What agy acp leaves behind: the conversation, and no presence file.
      writeFileSync(join(home.dirs.antigravityDir, "conversations", `${A}.db`), "");
      const { integration, add, stored, runs } = pollWith(home, { probe: fakeProbe([], null, []).probe });
      const link = add(antigravity(A));
      runs.set(A, run("succeeded", "2026-10-17T10:05:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "finished", inApp: false, endedAt: "2026-10-17T10:05:00.000Z" });
      // A timeout, a killed agy or a board restart all fail the run.
      runs.set(A, run("failed", "2026-10-17T10:06:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "failed", inApp: false, endedAt: "2026-10-17T10:06:00.000Z" });
    });

    it("shows an ended Antigravity run's conversation as running again once agy holds its lock", async () => {
      const home = tempHome();
      // `agy --conversation <id>` in a terminal holds the presence lock, as no ACP run does.
      const lock = home.antigravityConversation(A);
      const { integration, add, stored, runs } = pollWith(home, { probe: fakeProbe([], null, [lock]).probe });
      const link = add(antigravity(A));
      runs.set(A, run("succeeded", "2026-10-17T10:05:00.000Z"));
      await integration.pollLive();
      expect(stored.get(link.id)).toEqual({ status: "running", inApp: false });
    });

    it("refreshes just that session's link, as the run is linked and ended", async () => {
      const home = tempHome();
      const { integration, add, stored, runs } = pollWith(home);
      const mine = add(claude(A));
      const other = add(claude(B));
      runs.set(A, run("running"));
      await integration.refreshSession(A.toUpperCase());
      expect(stored.get(mine.id)?.status).toBe("busy");
      expect(stored.has(other.id)).toBe(false);
      await integration.refreshSession("00000000-0000-4000-8000-000000000000");
    });
  });
});
