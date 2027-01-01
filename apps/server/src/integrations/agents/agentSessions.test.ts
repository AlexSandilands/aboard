import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHarness, AgentSessionRef, AgentSessionSnapshot, SailRun, TaskLink } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import {
  createAgentSessionsIntegration,
  createSessionStatusReader,
  isCodexAppServer,
  systemProcessProbe,
  sessionKey,
  shareSessionReads,
  START_TIME_TTL_MS,
  type AgentSessionServices,
  type LockHolders,
  type ProcessProbe,
} from "./agentSessions.ts";
import { type LaunchSpec, type TerminalHost } from "../terminal.ts";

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

  it("ignores a file whose pid now belongs to another process", async () => {
    const home = tempHome();
    home.claudeFile(100, { sessionId: A, status: "busy", procStart: "111" });
    const reader = createSessionStatusReader({ dirs: home.dirs, probe: fakeProbe([100], { 100: "999" }).probe });
    expect((await reader.read([claude(A)])).get(sessionKey(claude(A)))?.status).toBe("not_running");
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
});

describe("Codex session status", () => {
  it("tells an app server by its arguments, and takes a doubtful one for a server", () => {
    const server = (...args: string[]) => isCodexAppServer(args);
    expect(server("/x/bin/codex", "app-server", "--listen", "unix://", "--managed-daemon")).toBe(true);
    // As macOS splits them.
    expect(server("/Volumes/my", "disk/codex", "-c", 'a=["b",', '"c"]', "app-server")).toBe(true);
    expect(server("codex", "Fix", "the", "app-server", "crash")).toBe(true);
    expect(server("codex", "Fix the app-server crash")).toBe(false);
    expect(server("codex", "resume", A)).toBe(false);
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
});
