import type { UsageService } from "../../services/usage.ts";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { readdir, stat as statFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  AGENT_HARNESSES,
  AgentSessionRef,
  canFork,
  harnessCliSetting,
  isRunningSession,
  ResumeSessionInput as ResumeSessionInputSchema,
  resumeArgv,
  type AgentHarness,
  type AgentSessionSnapshot,
  type AgentSessionStatus,
  type SailRun,
  type ResumeCommand,
  type ResumeMode,
  type ResumeResult,
  type ResumeSessionInput,
  type TaskLink,
  type TerminalInfo,
  assertNever,
} from "@repo/contracts";
import { z } from "zod";
import type { EventBus } from "../../bus.ts";
import { AppError } from "../../errors.ts";
import type { SailService } from "../../services/sail.ts";
import type { LinksService, SettingsService } from "../../services/types.ts";
import { readAntigravityState } from "./antigravityState.ts";
import { readLocks, unlessMissing, type ReadLocks } from "./lockReads.ts";
import { createMacProbe, createToolRunner } from "./macProcesses.ts";
import { createCodexTurnReader, mayWorkFor } from "./codexState.ts";
import { createTitleReader, tidy } from "./claudeSessionTitle.ts";
import { canonicalPath, isInside } from "../../sail/worktrees.ts";
import { endProcess } from "../processTree.ts";
import { messageOf } from "../util.ts";
import { track } from "../loopMonitor.ts";
import { createSharedTimers, type SharedTimers } from "../sharing.ts";
import { findClaudeTranscript } from "../usage/claudeUsage.ts";
import { codexUsageFile } from "../usage/codexUsage.ts";
import {
  copyCommand,
  defaultShell,
  displayLaunch,
  readWtSettings,
  resolveTerminal,
  spawnTerminal,
  systemTerminalHost,
  type LaunchSpec,
  type ResolvedTerminal,
  type SpawnTerminal,
  type TerminalHost,
} from "../terminal.ts";
import type { Logger } from "../util.ts";

// Live status of linked Claude Code, Copilot CLI, Antigravity and Codex sessions, read from the files each harness
// keeps while a session runs. No format is documented, so anything unexpected reads as "unknown" rather than as a
// guess.

/** How long a Codex thread without a log may still be one that is starting its first turn. */
export const FIRST_TURN_MS = 60_000;

export interface SessionDirs {
  /** Claude Code's config dir: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  claudeDir: string;
  /** Copilot CLI's home: `$COPILOT_HOME`, else `~/.copilot`. */
  copilotDir: string;
  /**
   * Antigravity's CLI's data: `~/.gemini/antigravity-cli`, whatever GEMINI_HOME says (agy 1.5.19 ignores it). Not
   * `~/.gemini/antigravity`, which is the Antigravity app's.
   */
  antigravityDir: string;
  /**
   * The Antigravity desktop app's data: `~/.gemini/antigravity`. Its agents read agy's `~/.gemini/config`, so they get
   * the board's tools too and link their conversations as `antigravity` sessions, which agy can't reopen.
   */
  antigravityAppDir: string;
  /** Codex's home: `$CODEX_HOME`, else `~/.codex`. */
  codexHome: string;
}

/** Where agy keeps a conversation, which `agy --conversation <id>` reopens: none there, and it can't. */
const antigravityConversationFile = (dirs: Pick<SessionDirs, "antigravityDir">, sessionId: string): string =>
  join(dirs.antigravityDir, "conversations", `${sessionId}.db`);

/**
 * Which Antigravity keeps a conversation: agy ("cli"), the desktop app ("app") or neither here (null), from the
 * `conversations/<id>.db` each writes (Antigravity 2.36.0, agy 1.5.19). agy's wins, as the one the board can reopen.
 */
export function antigravityConversationOwner(
  dirs: Pick<SessionDirs, "antigravityDir" | "antigravityAppDir">,
  sessionId: string,
): "cli" | "app" | null {
  if (existsSync(antigravityConversationFile(dirs, sessionId))) return "cli";
  if (existsSync(join(dirs.antigravityAppDir, "conversations", `${sessionId}.db`))) return "app";
  return null;
}

/** OS process checks, injected so tests don't depend on real pids. */
export interface ProcessProbe {
  isAlive(pid: number): boolean;
  /**
   * When each pid's process started, in the form Claude Code writes as `procStart`. Pids it can't read are left out.
   * Null where the board can't tell (only Windows is checked so far), so pid reuse goes unnoticed there.
   */
  startTimes(pids: readonly number[]): Promise<Map<number, string> | null>;
  /**
   * Which of these files a process holds a lock on now, each with the pids that hold it. Null where the board can't
   * tell (Windows), so a session known only by a lock it holds reads as unknown there. Rejects when it couldn't be read
   * this time, which says nothing about whether one is held.
   */
  lockHolders(files: readonly LockFile[]): Promise<LockHolders | null>;
  /** What the board has to know of each process. Rejects when it couldn't be read this time. */
  about(pids: readonly number[]): Promise<ReadonlyMap<number, ProcessAbout>>;
  /**
   * The folder the process runs in; null where the board can't tell (Windows), or it is gone. Rejects when it couldn't be
   * read this time.
   */
  cwd(pid: number): Promise<string | null>;
  /** The process's program and arguments; null and rejects as `cwd` does. macOS splits them at every space. */
  args(pid: number): Promise<readonly string[] | null>;
  /** Ends the process and what it started: asked first, or by force. */
  end(pid: number, force: boolean): void;
}

/** A lock file, and what the name of the process that locks it starts with on Linux. */
export interface LockFile {
  path: string;
  command: string;
}

/** Locked files by the path they were asked for, each with the pids that hold a lock on it. */
export type LockHolders = ReadonlyMap<string, readonly number[]>;

export interface ProcessAbout {
  /** Whether T3 Code is this process's parent, or its parent's, and so on. False where the board can't tell (Windows). */
  underT3: boolean;
  /** When it started; null where the board can't tell (Windows), or it is gone. */
  startedAt: number | null;
  /** Which CLI's own process it is, by its name; null for any other program, and where the board can't tell (Windows). */
  cli: AgentHarness | null;
}

/**
 * Whether these are the arguments of a `codex app-server`, which runs many threads. On macOS, where they are split at
 * every space, a prompt with that word on its own counts too: better a session left running than a shared server ended.
 */
export const isCodexAppServer = (args: readonly string[]): boolean => args.includes("app-server");

/** The name T3 Code's processes go by on Linux (`/proc/<pid>/comm` of its desktop app and its server). */
const T3_PROCESS = "t3code";

const ClaudeSessionFile = z.object({
  pid: z.number().int().positive(),
  sessionId: z.string(),
  status: z.string().optional(),
  // What the user or `--name` called the session; Claude derives one from the folder and branch otherwise.
  name: z.string().optional(),
  nameSource: z.string().optional(),
  procStart: z.string().optional(),
  entrypoint: z.string().optional(),
});
type ClaudeSessionFile = z.infer<typeof ClaudeSessionFile>;

export interface ClaudeScan {
  sessions: ClaudeSessionFile[];
  /** Pids of `<pid>.json` files we couldn't read; one may be the session we are looking for. */
  unreadable: number[];
}

/** Reads `<claudeDir>/sessions/<pid>.json`. Null when the folder can't be listed. */
export function scanClaudeSessions(claudeDir: string): ClaudeScan | null {
  const dir = join(claudeDir, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const scan: ClaudeScan = { sessions: [], unreadable: [] };
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    try {
      const parsed = ClaudeSessionFile.safeParse(JSON.parse(readFileSync(join(dir, name), "utf8")));
      if (parsed.success) scan.sessions.push(parsed.data);
      else scan.unreadable.push(Number(match[1]));
    } catch {
      // Being written right now, or not JSON at all.
      scan.unreadable.push(Number(match[1]));
    }
  }
  return scan;
}

/** Claude Code's `status` field mapped to ours; anything new only says it runs. */
const claudeRunStatus = (status: string | undefined): AgentSessionStatus =>
  status === "busy" ? "busy" : status === "idle" ? "idle" : "running";

/**
 * Whether another program runs the session, so no terminal has it: T3 Code says `t3-code` (Claude Code 2.1.358), an app on
 * the Agent SDK, as T3 Code was before, `sdk-ts` or `sdk-py`, and `claude -p`, which Sail's headless runs and scripts
 * start, `sdk-cli`. In a terminal it is `cli`. The Claude desktop app's `claude-desktop` isn't one: `inApp` is shown as
 * running in T3 Code.
 */
const inApp = (entrypoint: string | undefined): boolean =>
  entrypoint === "t3-code" || (entrypoint?.startsWith("sdk") ?? false);

const SNAPSHOT_UNKNOWN: AgentSessionSnapshot = { status: "unknown", inApp: false };
const SNAPSHOT_NOT_RUNNING: AgentSessionSnapshot = { status: "not_running", inApp: false };

/** How long a pid's start time is trusted before it is read again. Reading it on Windows takes a few seconds. */
export const START_TIME_TTL_MS = 5 * 60_000;

export interface SessionStatusReader {
  /** Snapshots for each ref, keyed by `${harness}:${sessionId}`. */
  read(refs: readonly AgentSessionRef[]): Promise<Map<string, AgentSessionSnapshot>>;
  /**
   * The processes that have the session open now and are its own: an app's that runs it among others (T3 Code, the
   * Agent SDK) is told by `inApp`, and has no pids here.
   */
  processes(ref: AgentSessionRef): Promise<{ pids: number[]; inApp: boolean }>;
}

export const sessionKey = (ref: Pick<AgentSessionRef, "harness" | "sessionId">) => `${ref.harness}:${ref.sessionId}`;

export function createSessionStatusReader(deps: {
  dirs: SessionDirs;
  probe: ProcessProbe;
  now?: () => number;
  /** What an open agy conversation is doing; injected by tests that have no agy files. */
  readAntigravity?: typeof readAntigravityState;
  readLocks?: ReadLocks;
  log?: Logger;
}): SessionStatusReader {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;
  /** What each read last failed with, so that a poll every 20 seconds says it once. */
  const failures = new Map<string, string>();
  /** Null when the read failed, which makes the sessions behind it unknown: the log is where the reason is. */
  const orLogged = async <T>(what: string, read: Promise<T>): Promise<T | null> => {
    try {
      const result = await read;
      failures.delete(what);
      return result;
    } catch (error) {
      const message = messageOf(error);
      if (failures.get(what) !== message) log.warn(`[sessions] couldn't read ${what}: ${message}`);
      failures.set(what, message);
      return null;
    }
  };
  // `${pid}:${procStart}` → whether that pid's process is the one that wrote the file, and when we checked.
  const verified = new Map<string, { same: boolean; at: number }>();
  const titles = createTitleReader(deps.dirs.claudeDir);
  const codexTurns = createCodexTurnReader(deps.dirs.codexHome, now);

  /** Drops session files whose pid now belongs to another process. */
  const sameProcess = async (sessions: ClaudeSessionFile[]): Promise<ClaudeSessionFile[]> => {
    const key = (s: ClaudeSessionFile) => `${s.pid}:${s.procStart}`;
    // By age, not by who asked: another board's sessions, read by another call, are still good.
    for (const [k, { at }] of verified) if (now() - at > START_TIME_TTL_MS) verified.delete(k);
    // Kept apart from `verified`, which another call may clear while this one waits for the start times.
    const reused = new Set(sessions.map(key).filter((k) => verified.get(k)?.same === false));
    const stale = sessions.filter((s) => s.procStart && !verified.has(key(s)));
    if (stale.length) {
      const starts = await deps.probe.startTimes([...new Set(stale.map((s) => s.pid))]).catch(() => null);
      for (const s of stale) {
        const start = starts?.get(s.pid);
        const same = start === undefined || start === s.procStart;
        verified.set(key(s), { same, at: now() });
        if (!same) reused.add(key(s));
      }
    }
    return sessions.filter((s) => !reused.has(key(s)));
  };

  /** A live session's own name, unless Claude only derived it from the folder, then the transcript's title. */
  const titleOf = (ref: AgentSessionRef, live: readonly ClaudeSessionFile[]): string | null => {
    const named = live.find((s) => tidy(s.name) && s.nameSource !== "derived");
    return tidy(named?.name) ?? titles.read(ref.sessionId, ref.cwd);
  };

  const claude = async (refs: readonly AgentSessionRef[], out: Map<string, AgentSessionSnapshot>) => {
    if (!refs.length) return;
    const scan = scanClaudeSessions(deps.dirs.claudeDir);
    if (!scan) {
      for (const ref of refs) {
        const title = titleOf(ref, []);
        out.set(sessionKey(ref), title ? { ...SNAPSHOT_UNKNOWN, title } : SNAPSHOT_UNKNOWN);
      }
      return;
    }
    const wanted = new Set(refs.map((r) => r.sessionId));
    const alive = await sameProcess(
      scan.sessions.filter((s) => wanted.has(s.sessionId.toLowerCase()) && deps.probe.isAlive(s.pid)),
    );
    const unreadableAlive = scan.unreadable.some((pid) => deps.probe.isAlive(pid));
    for (const ref of refs) {
      const mine = alive.filter((s) => s.sessionId.toLowerCase() === ref.sessionId);
      if (mine.length) {
        // Two processes may have it: T3 Code's, idle since its turn, beside a terminal. The one that isn't known to be
        // idle speaks for both, which may wait on the user (`running`), and it is an app's only when no terminal does.
        const statuses = new Set(mine.map((s) => claudeRunStatus(s.status)));
        const status = statuses.has("busy") ? "busy" : statuses.has("running") ? "running" : "idle";
        const title = titleOf(ref, mine);
        const app = mine.filter((s) => claudeRunStatus(s.status) === status).every((s) => inApp(s.entrypoint));
        out.set(sessionKey(ref), { status, inApp: app, ...(title ? { title } : {}) });
      } else {
        const base = unreadableAlive ? SNAPSHOT_UNKNOWN : SNAPSHOT_NOT_RUNNING;
        const title = titleOf(ref, []);
        out.set(sessionKey(ref), title ? { ...base, title } : base);
      }
    }
  };

  /** The `inuse.<pid>.lock` files of a Copilot session; none when it has no folder yet. */
  const copilotPids = (sessionId: string): number[] => {
    try {
      return readdirSync(join(deps.dirs.copilotDir, "session-state", sessionId)).flatMap((name) => {
        const match = /^inuse\.(\d+)\.lock$/.exec(name);
        return match ? [Number(match[1])] : [];
      });
    } catch {
      return [];
    }
  };

  /** `<copilotDir>/session-state/<id>/inuse.<pid>.lock` exists while a Copilot CLI process has the session open. */
  const copilot = (ref: AgentSessionRef): AgentSessionSnapshot => {
    const root = join(deps.dirs.copilotDir, "session-state");
    try {
      readdirSync(root);
    } catch {
      return SNAPSHOT_UNKNOWN;
    }
    try {
      readdirSync(join(root, ref.sessionId));
    } catch {
      // Copilot hasn't written this session (yet), so nothing has it open.
      return SNAPSHOT_NOT_RUNNING;
    }
    const pids = copilotPids(ref.sessionId);
    return pids.some((pid) => deps.probe.isAlive(pid)) ? { status: "running", inApp: false } : SNAPSHOT_NOT_RUNNING;
  };

  const presenceDir = join(deps.dirs.antigravityDir, "presence");
  const writerLocksDir = join(deps.dirs.codexHome, "thread-writer-locks");
  const lockFileOf = (ref: AgentSessionRef): LockFile =>
    ref.harness === "codex"
      ? {
          path: join(writerLocksDir, `${ref.sessionId}.lock`),
          command: AGENT_HARNESSES.codex.cli,
        }
      : {
          path: join(presenceDir, `${ref.sessionId}.lock`),
          command: AGENT_HARNESSES.antigravity.cli,
        };

  /**
   * Every thread's writer lock: a process that has a linked one may have others open too (`openBeside`). Codex's own
   * `.coordination.lock` beside them (codex-cli 0.180.0) is no thread's.
   */
  const writerLocks = async (): Promise<LockFile[]> => {
    const names = await (deps.readLocks ?? readLocks)(() => unlessMissing(readdir(writerLocksDir)));
    return (names ?? [])
      .filter((name) => /^[0-9a-f-]{36}\.lock$/i.test(name))
      .map((name) => ({
        path: join(writerLocksDir, name),
        command: AGENT_HARNESSES.codex.cli,
      }));
  };

  /**
   * A session known by a lock file its process holds while it has the session open. No lock means the harness hasn't
   * the session open here, unless the harness isn't where we look at all (no folder).
   */
  const heldLock = (dir: string, ref: AgentSessionRef, locked: LockHolders | null): AgentSessionSnapshot => {
    if (!locked) return SNAPSHOT_UNKNOWN;
    if (locked.has(lockFileOf(ref).path)) return { status: "running", inApp: false };
    return isDirectory(dir) ? SNAPSHOT_NOT_RUNNING : SNAPSHOT_UNKNOWN;
  };

  /**
   * `<antigravityDir>/presence/<id>.lock`: agy holds a lock on it while the conversation is open and leaves the file
   * when it exits (agy 1.5.19), so only a lock agy holds says it runs. While it does, agy's own SQLite files say
   * whether it is working, idle or waiting on the user (antigravityState.ts); they aren't read otherwise, since a
   * killed agy leaves them saying it works. Files that don't read as expected leave it at running.
   */
  const antigravity = (ref: AgentSessionRef, locked: LockHolders | null): AgentSessionSnapshot => {
    // Before anything is read of a folder that may not answer.
    if (!locked) return SNAPSHOT_UNKNOWN;
    // The desktop app holds no lock on an open, idle conversation (2.36.0), so its presence files can't say it runs.
    if (antigravityConversationOwner(deps.dirs, ref.sessionId) === "app") return SNAPSHOT_UNKNOWN;
    const held = heldLock(presenceDir, ref, locked);
    if (held.status !== "running") return held;
    const state = (deps.readAntigravity ?? readAntigravityState)(deps.dirs.antigravityDir, ref.sessionId);
    return state ? { ...held, ...state } : held;
  };

  /**
   * `<codexHome>/thread-writer-locks/<threadId>.lock`: whichever Codex process has the thread loaded holds a lock on
   * it: the interactive CLI for as long as it is open, turn or no turn, and `codex exec`, the app-server service and
   * the ChatGPT app's bundled Codex too. The CLI deletes the file when it exits; other holders have left it
   * (codex-cli 0.172.0). T3 Code runs its Codex threads through a `codex app-server` of its own, which keeps a
   * thread locked while it has it loaded: a holder under T3 Code means the thread is open there. Codex refuses a
   * second writer, so the session is running either way, and `codex resume` in a terminal wouldn't get it.
   *
   * While the lock is held, the end of the thread's log says whether a turn runs (codexState.ts). A log that doesn't say
   * leaves it at running, and so does another thread of the same process that may be at work for it (`worksBeside`): a
   * Codex agent's subagents are threads of its process, which go on after its own turn.
   */
  const codex = async (
    ref: AgentSessionRef,
    locked: LockHolders | null,
    about: ReadonlyMap<number, ProcessAbout> | null,
  ): Promise<AgentSessionSnapshot> => {
    const open = heldLock(writerLocksDir, ref, locked);
    if (open.status !== "running") return open;
    // Whether it is open in T3 Code decides what the card offers, so it isn't guessed.
    if (!about) return SNAPSHOT_UNKNOWN;
    const holders = locked!.get(lockFileOf(ref).path)!;
    const held = {
      ...open,
      inApp: holders.some((pid) => about.get(pid)?.underT3),
    };
    const starts = holders.map((pid) => about.get(pid)?.startedAt ?? null);
    // A turn from before every process that has it now was cut off with the one it ran in.
    const openedAt = starts.length && !starts.includes(null) ? Math.min(...(starts as number[])) : null;
    const turn = await codexTurns.read(ref.sessionId, openedAt);
    if (turn === null) return held;
    if (turn === "idle") {
      for (const other of openBeside(ref, locked!)) {
        if (await worksBeside(ref, other)) return held;
      }
    }
    return { ...held, status: turn };
  };

  /**
   * Whether another thread of the session's process may be at work for it. Sail starts a task once its planning session
   * is idle, so whatever can't be told is a yes.
   */
  const worksBeside = async (ref: AgentSessionRef, other: string): Promise<boolean> => {
    if ((await codexTurns.read(other)) === "idle") return false;
    const family = await codexTurns.family(other);
    if (family === null) return true;
    if (family === "no log") return !(await isLockedAWhile(other));
    const own = await codexTurns.family(ref.sessionId);
    if (own === null || own === "no log") return true;
    // A subagent of a thread that may be at work for the session is too, also once that thread's own turn has ended.
    const above = new Set([other]);
    for (const threadId of above) {
      const its = threadId === other ? family : await codexTurns.family(threadId);
      if (its === null || its === "no log" || mayWorkFor(ref.sessionId, own, its)) return true;
      for (const id of [its.root, ...its.parents]) above.add(id);
    }
    return false;
  };

  /** Codex writes a thread's log at its first turn, so one that was only just opened may be about to have it. */
  const isLockedAWhile = async (threadId: string): Promise<boolean> => {
    try {
      const path = join(writerLocksDir, `${threadId}.lock`);
      const lock = await (deps.readLocks ?? readLocks)(() => unlessMissing(statFile(path)));
      return lock !== null && now() - lock.mtimeMs > FIRST_TURN_MS;
    } catch {
      return false;
    }
  };

  /** The other Codex threads that a process holding this one's lock has open. */
  const openBeside = (ref: AgentSessionRef, locked: LockHolders): string[] => {
    const own = lockFileOf(ref).path;
    const pids = new Set(locked.get(own));
    return [...locked].flatMap(([path, holders]) =>
      path !== own && dirname(path) === writerLocksDir && holders.some((pid) => pids.has(pid))
        ? [basename(path, ".lock").toLowerCase()]
        : [],
    );
  };

  return {
    async processes(ref) {
      if (ref.harness === "claude-code") {
        const found = await sameProcess(
          (scanClaudeSessions(deps.dirs.claudeDir)?.sessions ?? []).filter(
            (s) => s.sessionId.toLowerCase() === ref.sessionId && deps.probe.isAlive(s.pid),
          ),
        );
        const own = found.filter((s) => !inApp(s.entrypoint));
        return { pids: own.map((s) => s.pid), inApp: own.length < found.length };
      }
      const held =
        ref.harness === "copilot-cli"
          ? copilotPids(ref.sessionId).filter((pid) => deps.probe.isAlive(pid))
          : [...((await deps.probe.lockHolders([lockFileOf(ref)]))?.get(lockFileOf(ref).path) ?? [])];
      if (held.length === 0) return { pids: [], inApp: false };
      // A Codex process may be a server, which has other sessions open too. An app's runs outside the session's folder,
      // but Codex's own service keeps the folder of whichever CLI started it, which may be this one: its arguments tell.
      const about = await deps.probe.about(held);
      const own: number[] = [];
      for (const pid of held) {
        const holder = about.get(pid);
        if (holder?.underT3) continue;
        // macOS says who has the file open, which may be any program that looks at it.
        if (ref.harness !== "copilot-cli" && holder?.cli !== ref.harness) continue;
        if (ref.harness === "codex") {
          const args = await deps.probe.args(pid);
          if (!args || isCodexAppServer(args)) continue;
        }
        const cwd = await deps.probe.cwd(pid);
        const isOwn =
          cwd === null ? ref.harness === "copilot-cli" : isInside(canonicalPath(cwd), canonicalPath(ref.cwd));
        if (isOwn) own.push(pid);
      }
      return { pids: own, inApp: own.length < held.length };
    },
    async read(refs) {
      const out = new Map<string, AgentSessionSnapshot>();
      await claude(
        refs.filter((r) => r.harness === "claude-code"),
        out,
      );
      // Read once per poll, and only when there is a session known by its lock to look for.
      const agyRefs = refs.filter((r) => r.harness === "antigravity");
      const codexRefs = refs.filter((r) => r.harness === "codex");
      let locked: LockHolders | null = null;
      let codexLocks: LockFile[] | null = null;
      let about: ReadonlyMap<number, ProcessAbout> | null = null;
      if (agyRefs.length || codexRefs.length) {
        if (codexRefs.length) codexLocks = await orLogged("Codex's lock files", writerLocks());
        const files = [...agyRefs.map(lockFileOf), ...(codexLocks ?? [])];
        locked = await orLogged("which sessions are open", deps.probe.lockHolders(files));
        const holders = new Set(codexRefs.flatMap((ref) => locked?.get(lockFileOf(ref).path) ?? []));
        if (holders.size) about = await orLogged("what runs the open Codex sessions", deps.probe.about([...holders]));
      }
      for (const ref of refs) {
        switch (ref.harness) {
          case "claude-code":
            break;
          case "copilot-cli":
            out.set(sessionKey(ref), copilot(ref));
            break;
          case "antigravity":
            out.set(sessionKey(ref), antigravity(ref, locked));
            break;
          case "codex":
            out.set(sessionKey(ref), await codex(ref, codexLocks && locked, about));
            break;
          default:
            assertNever(ref.harness, "harness");
        }
      }
      return out;
    },
  };
}

/**
 * One reader for every board's store on a machine: calls made in the same turn (the stores' polls hang on one timer) are
 * one read of the harnesses' files and of the locks, and each gets only the sessions it asked for.
 */
export function shareSessionReads(reader: SessionStatusReader): SessionStatusReader {
  let batch: { refs: AgentSessionRef[]; result: Promise<Map<string, AgentSessionSnapshot>> } | null = null;
  return {
    processes: (ref) => reader.processes(ref),
    async read(refs) {
      if (refs.length === 0) return new Map();
      if (!batch) {
        const mine: AgentSessionRef[] = [];
        // A turn later, so that whoever asks before the read starts is in it.
        const result = Promise.resolve().then(() => {
          batch = null;
          return reader.read([...new Map(mine.map((ref) => [sessionKey(ref), ref])).values()]);
        });
        batch = { refs: mine, result };
      }
      batch.refs.push(...refs);
      const all = await batch.result;
      return new Map(
        refs.flatMap((ref) => {
          const key = sessionKey(ref);
          const snapshot = all.get(key);
          return snapshot ? [[key, snapshot] as const] : [];
        }),
      );
    },
  };
}

// ── The real process probe ───────────────────────────────────────────────

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Process start times as Windows FILETIMEs, which is what Claude Code writes as `procStart` there. One PowerShell
 * call for all pids; pids are numbers, so nothing from a file reaches the command as text.
 */
function windowsStartTimes(pids: readonly number[]): Promise<Map<number, string>> {
  const script =
    `Get-Process -Id ${pids.map((pid) => Math.trunc(pid)).join(",")} -ErrorAction SilentlyContinue | ` +
    'ForEach-Object { try { "$($_.Id) $($_.StartTime.ToFileTimeUtc())" } catch {} }';
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 15_000, windowsHide: true },
      (error, stdout) => {
        // Get-Process exits non-zero when some pid is gone; the lines for the rest are still good.
        if (error && !stdout) return reject(error);
        const starts = new Map<number, string>();
        for (const line of stdout.split(/\r?\n/)) {
          const match = /^(\d+) (\d+)$/.exec(line.trim());
          if (match) starts.set(Number(match[1]), match[2]!);
        }
        resolve(starts);
      },
    );
  });
}

/**
 * The locks held in Linux's /proc/locks, one a line: `1: FLOCK  ADVISORY  WRITE 1234 00:23:8768324 0 EOF`, with the pid
 * that holds each (-1 for an open file description's lock, which no one pid holds). A line with `->` is a process
 * waiting for a lock, which holds nothing.
 */
export function parseProcLocks(text: string): { pid: number; inode: number }[] {
  const locks: { pid: number; inode: number }[] = [];
  for (const line of text.split("\n")) {
    const match = /^\d+:\s+(?!->)\S+\s+\S+\s+\S+\s+(-?\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/i.exec(line);
    if (match) locks.push({ pid: Number(match[1]), inode: Number(match[2]) });
  }
  return locks;
}

/**
 * The inodes locked by a process whose name starts with `command`, with the pids that hold each. A lock is matched to
 * a file by its inode alone (see `procLockHolders`), so the holder's name keeps another program's lock
 * on a same-numbered file elsewhere out.
 */
export function lockHoldersOf(
  locks: readonly { pid: number; inode: number }[],
  command: string,
  nameOf: (pid: number) => string | null,
): Map<number, number[]> {
  const names = new Map<number, string | null>();
  const holders = new Map<number, number[]>();
  for (const { pid, inode } of locks) {
    if (pid <= 0) continue;
    if (!names.has(pid)) names.set(pid, nameOf(pid));
    if (!names.get(pid)?.startsWith(command)) continue;
    const pids = holders.get(inode);
    if (!pids) holders.set(inode, [pid]);
    else if (!pids.includes(pid)) pids.push(pid);
  }
  return holders;
}

const procName = (pid: number): string | null => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    // Gone since it was listed.
    return null;
  }
};

/** By how the name starts, as `lockHoldersOf` goes by it. */
function procCli(pid: number): AgentHarness | null {
  const name = procName(pid);
  return (["codex", "antigravity"] as const).find((harness) => name?.startsWith(AGENT_HARNESSES[harness].cli)) ?? null;
}

/** The parent's pid from `/proc/<pid>/stat`, whose second field (the name, in parentheses) may hold spaces. */
export function parentPidOf(stat: string): number | null {
  const match = /\)\s+\S+\s+(\d+)/.exec(stat.slice(stat.lastIndexOf(")")));
  return match ? Number(match[1]) : null;
}

/** Ticks a second in `/proc/<pid>/stat`: Linux reports 100 to programs whatever its own clock runs at. */
const PROC_TICKS = 100;

/** When a process started, from its `/proc/<pid>/stat` (field 22, in ticks since the boot) and `/proc/stat` (`btime`). */
export function startedAtOf(stat: string, system: string): number | null {
  const ticks = Number(
    stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19],
  );
  const boot = Number(/^btime (\d+)$/m.exec(system)?.[1]);
  return Number.isFinite(ticks) && Number.isFinite(boot) ? boot * 1000 + (ticks * 1000) / PROC_TICKS : null;
}

function procStartedAt(pid: number): number | null {
  try {
    return startedAtOf(readFileSync(`/proc/${pid}/stat`, "utf8"), readFileSync("/proc/stat", "utf8"));
  } catch {
    return null;
  }
}

function procDescendsFrom(pid: number, command: string): boolean {
  // A chain this long is a loop or a pid reused under us; real ones are a handful deep.
  for (let current = pid, depth = 0; current > 1 && depth < 64; depth++) {
    let parent: number | null;
    try {
      parent = parentPidOf(readFileSync(`/proc/${current}/stat`, "utf8"));
    } catch {
      return false;
    }
    if (parent === null || parent <= 1) return false;
    if (procName(parent)?.startsWith(command)) return true;
    current = parent;
  }
  return false;
}

/**
 * Matched by inode, and not device: /proc/locks names the filesystem's device, which on btrfs isn't the one stat gives.
 * agy holds its lock itself (a FLOCK under its own pid, agy 1.5.19), and every holder of a Codex thread seen, the ChatGPT
 * app's bundled Codex included, is named `codex` (codex-cli 0.172.0).
 */
async function procLockHolders(files: readonly LockFile[]): Promise<LockHolders | null> {
  let locks: { pid: number; inode: number }[];
  try {
    locks = parseProcLocks(readFileSync("/proc/locks", "utf8"));
  } catch {
    return null;
  }
  const byCommand = new Map<string, Map<number, number[]>>();
  const holders = new Map<string, number[]>();
  for (const { path, command } of files) {
    let inodes = byCommand.get(command);
    if (!inodes) byCommand.set(command, (inodes = lockHoldersOf(locks, command, procName)));
    const found = await unlessMissing(statFile(path));
    const pids = found && inodes.get(found.ino);
    if (pids) holders.set(path, pids);
  }
  return holders;
}

const linuxProbe: Pick<ProcessProbe, "lockHolders" | "about" | "cwd" | "args"> = {
  lockHolders: (files) => readLocks(() => procLockHolders(files)),
  about: async (pids) =>
    new Map(
      pids.map((pid) => [
        pid,
        {
          underT3: procDescendsFrom(pid, T3_PROCESS),
          startedAt: procStartedAt(pid),
          cli: procCli(pid),
        },
      ]),
    ),
  cwd: async (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  },
  args: async (pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    } catch {
      return null;
    }
  },
};

/** Where nothing says who has a file open: Windows. */
const blindProbe: typeof linuxProbe = {
  lockHolders: async () => null,
  about: async () => new Map(),
  cwd: async () => null,
  args: async () => null,
};

export const systemProcessProbe: ProcessProbe = {
  isAlive: isPidAlive,
  startTimes: (pids) => (process.platform === "win32" && pids.length ? windowsStartTimes(pids) : Promise.resolve(null)),
  ...(process.platform === "linux"
    ? linuxProbe
    : process.platform === "darwin"
      ? createMacProbe(createToolRunner())
      : blindProbe),
  end: endProcess,
};

// ── The integration: polling and resuming ────────────────────────────────

export const SESSION_INTERVAL_MS = 20_000;
/** How long a session that was asked to end gets before it is killed, and how often that is looked at. */
const END_GRACE_MS = 5_000;
const END_LOOK_MS = 100;
/** A poll that takes this long is given up on, so one hung read (PowerShell, a stalled disk) can't end polling. */
export const SESSION_POLL_TIMEOUT_MS = 30_000;

/** A session id that only shows what a terminal setting would run. */
const EXAMPLE_SESSION_ID = "00000000-0000-4000-8000-000000000000";

export interface AgentSessionServices {
  links: Pick<LinksService, "listByKind" | "setSnapshot" | "get" | "setWindow">;
  settings: Pick<SettingsService, "get">;
  sail: Pick<SailService, "runForSession">;
  /** Optional so tests that fake the services needn't; the board's own always has it. */
  usage?: Pick<UsageService, "scanSession">;
}

/**
 * What a Sail run says of the headless session it made: working while the run is going, then finished or
 * failed. The process behind it isn't one anyone can read from the harness's files while it runs. A run that never
 * started (skipped, a dry run) has no session, so only queued, running, failed and succeeded come here.
 */
export function runSnapshot(run: Pick<SailRun, "status" | "finishedAt" | "updatedAt">): AgentSessionSnapshot {
  if (run.status === "queued" || run.status === "running") return { status: "busy", inApp: false };
  return {
    status: run.status === "failed" ? "failed" : "finished",
    inApp: false,
    endedAt: run.finishedAt ?? run.updatedAt,
  };
}

const runIsGoing = (run: Pick<SailRun, "status">): boolean => run.status === "queued" || run.status === "running";

const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

type SessionLink = Extract<TaskLink, { kind: "agent_session" }>;

export interface AgentSessionsIntegration {
  /** Reads every linked session's status and stores what changed. */
  pollLive(): Promise<void>;
  /**
   * Reads the status of sessions this machine started that no link here names: a Cortex's tasks, whose links live on
   * Cortex alone (ADR 0042). Keyed by `sessionKey`; a session it can't read is left out.
   */
  statusOf(refs: readonly AgentSessionRef[]): Promise<Map<string, AgentSessionSnapshot>>;
  /**
   * Which of these sessions this machine has: their history is in the harness's files here, or a run or a process here
   * is theirs. Keyed by `sessionKey`. A status can't say, as one that was never here reads as not running.
   */
  found(refs: readonly AgentSessionRef[]): Promise<Set<string>>;
  /** Refreshes one link. False when it isn't an agent session. */
  refresh(link: TaskLink): Promise<boolean>;
  /** Refreshes the link of this session, if the board has one: its Sail run was linked or ended. */
  refreshSession(sessionId: string): Promise<void>;
  /**
   * Ends a CLI session on this machine (fleet.md#stopping-a-running-task): `stopped`, `not_running`, or `in_app` for
   * one an app runs, whose process isn't the session's to end. `still_running` when it outlived being killed.
   */
  end(link: SessionLink): Promise<"stopped" | "not_running" | "in_app" | "still_running">;
  /** What to paste to resume by hand, for the shell "Open in terminal" would use. */
  resumeCommand(linkId: string, mode: ResumeMode): ResumeCommand;
  /**
   * Opens the session in a new terminal. Throws CONFLICT when it is running (unless forced, or forking, which
   * starts a new session), VALIDATION when its folder is gone. A terminal that won't start isn't an error: the
   * result carries the command to copy instead.
   */
  resume(linkId: string, input: ResumeSessionInput): Promise<ResumeResult>;
  terminalInfo(): TerminalInfo;
  start(): void;
  stop(): void;
}

export function createAgentSessionsIntegration(deps: {
  services: () => AgentSessionServices;
  bus: Pick<EventBus, "size">;
  dirs: SessionDirs;
  userHome: string;
  /**
   * This server's own id. A session whose link names another machine ran there: its files and its process aren't
   * here, so nothing here reads or resumes it, and its status comes with that machine's changes to the task.
   */
  machineId?: string;
  /**
   * Why a session can't be opened again because its task has moved to another machine since; null when it can.
   * A board's: a runner holds only the tasks it was given.
   */
  movedAway?: (link: SessionLink) => string | null;
  /** Poll with no browser connected: a runner has none, and its board shows what it reads. */
  always?: boolean;
  probe?: ProcessProbe;
  /** Shared with the machine's other stores, on a runner; this one's own unless set. */
  reader?: SessionStatusReader;
  timers?: SharedTimers;
  host?: () => TerminalHost;
  spawn?: SpawnTerminal;
  log?: Logger;
}): AgentSessionsIntegration {
  const reader =
    deps.reader ??
    createSessionStatusReader({
      dirs: deps.dirs,
      probe: deps.probe ?? systemProcessProbe,
      ...(deps.log ? { log: deps.log } : {}),
    });
  const timers = deps.timers ?? createSharedTimers();
  const host = deps.host ?? systemTerminalHost;
  const spawnFn = deps.spawn ?? spawnTerminal;
  const log = deps.log ?? console;
  let polling: Promise<void> | null = null;
  let leaveTimer: (() => void) | null = null;

  /** Whether the session is on this machine. */
  const here = (link: SessionLink): boolean => !link.ref.machine || link.ref.machine.id === deps.machineId;

  const sessionLinks = (): SessionLink[] =>
    deps
      .services()
      .links.listByKind("agent_session")
      .filter((l): l is SessionLink => l.kind === "agent_session" && here(l));

  /**
   * Reads each session's status. A headless session Sail ran takes it from the run: working while the run goes,
   * finished or failed once it ended, unless the process is alive again (someone resumed it) and says so itself.
   * `guessed`: the status is of a run that doesn't say which harness it ran on, so the session may be another's.
   */
  const read = async (
    refs: readonly AgentSessionRef[],
  ): Promise<Map<string, { snapshot: AgentSessionSnapshot; going: boolean; guessed: boolean }>> => {
    const s = deps.services();
    const runs = new Map(
      refs.flatMap((ref) => {
        const run = s.sail.runForSession(ref.sessionId, ref.harness);
        // A terminal run ends once its session opens, which then goes on in its terminal: its files say how it is.
        return run && run.runner !== "terminal" ? [[sessionKey(ref), run] as const] : [];
      }),
    );
    const files = await reader.read(
      refs.filter((ref) => !runIsGoing(runs.get(sessionKey(ref)) ?? { status: "succeeded" })),
    );
    const out = new Map<string, { snapshot: AgentSessionSnapshot; going: boolean; guessed: boolean }>();
    for (const ref of refs) {
      const key = sessionKey(ref);
      const run = runs.get(key);
      const live = files.get(key);
      // A run's snapshot says nothing of the session's title, which a label-less link falls back on: keep the one read.
      const fromRun = run && (runIsGoing(run) || !isRunningSession(live?.status));
      const snapshot = !run
        ? live
        : fromRun
          ? { ...runSnapshot(run), ...(live?.title ? { title: live.title } : {}) }
          : live;
      if (snapshot) {
        out.set(key, { snapshot, going: !!run && runIsGoing(run), guessed: !!fromRun && !run.model });
      }
    }
    return out;
  };

  /** Whether the harness keeps this session's history here. */
  const hasFiles = async ({ harness, sessionId, cwd }: AgentSessionRef): Promise<boolean> => {
    switch (harness) {
      case "claude-code":
        return (await findClaudeTranscript(deps.dirs.claudeDir, sessionId, cwd, true)) !== null;
      case "codex":
        return (await codexUsageFile(deps.dirs.codexHome, sessionId)) !== null;
      case "copilot-cli":
        return existsSync(join(deps.dirs.copilotDir, "session-state", sessionId));
      case "antigravity":
        return antigravityConversationOwner(deps.dirs, sessionId) !== null;
      default:
        return assertNever(harness, "harness");
    }
  };

  /** Reads and stores each link's status. */
  const store = async (links: readonly SessionLink[]): Promise<Map<string, AgentSessionSnapshot>> => {
    const s = deps.services();
    const statuses = await read(links.map((l) => l.ref));
    const snapshots = new Map<string, AgentSessionSnapshot>();
    for (const link of links) {
      const key = sessionKey(link.ref);
      const got = statuses.get(key);
      if (!got) continue;
      const { snapshot, going } = got;
      snapshots.set(key, snapshot);
      s.links.setSnapshot(link.id, snapshot);
      // A live session's tokens are read as it works; the sweep (services/usage.ts) catches the rest.
      // Not awaited: the status poll doesn't wait on a long transcript, and reads of one session queue behind each other.
      if (isRunningSession(snapshot.status) || going) {
        void s.usage
          ?.scanSession({ harness: link.ref.harness, sessionId: link.ref.sessionId, cwd: link.ref.cwd })
          // An unreadable transcript doesn't stop the status poll.
          .catch(() => false);
      }
    }
    return snapshots;
  };

  const pollLive = (): Promise<void> => {
    // A poll that times out is only given up on, not stopped: if it finishes later it may overwrite a newer
    // snapshot, which the next poll corrects.
    // `.finally` runs after this assignment even when the poll has nothing to await; resetting inside the async
    // function would run first in that case and leave `polling` set for good.
    polling ??= withTimeout(
      (async () => {
        const links = sessionLinks();
        if (links.length) await store(links);
      })(),
      SESSION_POLL_TIMEOUT_MS,
    )
      .catch((error: unknown) => log.warn(`[sessions] poll failed: ${messageOf(error)}`))
      .finally(() => {
        polling = null;
      });
    return polling;
  };

  /** The stored link, checked again: the command is built from it alone, never from the request. */
  const sessionOf = (linkId: string, mode: ResumeMode): { link: SessionLink; ref: AgentSessionRef } => {
    const link = deps.services().links.get(linkId);
    if (link.kind !== "agent_session") throw new AppError("VALIDATION", "Not an agent session link");
    const parsed = AgentSessionRef.safeParse(link.ref);
    if (!parsed.success) throw new AppError("VALIDATION", "The link's session id or folder isn't valid");
    if (mode === "fork" && !canFork(parsed.data.harness)) {
      throw new AppError("VALIDATION", `${AGENT_HARNESSES[parsed.data.harness].label} sessions can't be forked`);
    }
    return { link, ref: parsed.data };
  };

  const terminal = (): { resolved: ResolvedTerminal | null; error: string | null; host: TerminalHost } => {
    const h = host();
    try {
      const settings = deps.services().settings.get();
      return { resolved: resolveTerminal(settings.terminal, h, settings.terminalOpenIn), error: null, host: h };
    } catch (error) {
      return { resolved: null, error: messageOf(error), host: h };
    }
  };

  /** The CLI path set in Settings for a harness, else null: then the bare name is left for the terminal's PATH. */
  const configuredCli = (harness: AgentHarness): string | null => {
    return harnessCliSetting(deps.services().settings.get(), harness);
  };

  /** The resume argv with the CLI the user configured, so a CLI that isn't on PATH still starts (as a new session does). */
  const argvFor = (ref: AgentSessionRef, mode: ResumeMode): string[] => {
    const [cli, ...args] = resumeArgv(ref, mode);
    return [configuredCli(ref.harness) ?? cli!, ...args];
  };

  const copyFor = (resolved: ResolvedTerminal | null, h: TerminalHost, ref: AgentSessionRef, mode: ResumeMode) =>
    copyCommand(resolved?.shell ?? defaultShell(h.platform), argvFor(ref, mode), ref.cwd);

  /** Brings a board-started session's window to the front. False when that couldn't be done, so the caller asks. */
  const focusWindow = async (resolved: ResolvedTerminal, window: string, cwd: string, h: TerminalHost) => {
    try {
      await spawnFn(resolved.focus!(window, cwd));
      return true;
    } catch (focusError) {
      log.warn(`[sessions] couldn't bring back the window ${window} on ${h.platform}: ${messageOf(focusError)}`);
      return false;
    }
  };

  /** A session that lives on another machine is opened there, where its folder and history are. */
  const elsewhere = (ref: AgentSessionRef): AppError =>
    new AppError(
      "CONFLICT",
      `This session ran on ${ref.machine?.name ?? "another machine"}, so it can't be opened from here. Open it there.`,
    );

  return {
    pollLive,

    async statusOf(refs) {
      return new Map([...(await read(refs))].map(([key, { snapshot }]) => [key, snapshot]));
    },

    async found(refs) {
      const out = new Set<string>();
      const statuses = await read(refs);
      for (const ref of refs) {
        const got = statuses.get(sessionKey(ref));
        const status = got?.snapshot.status;
        const seen = !got?.guessed && status !== undefined && status !== "unknown" && status !== "not_running";
        if (seen || (await hasFiles(ref))) out.add(sessionKey(ref));
      }
      return out;
    },

    async refresh(link) {
      if (link.kind !== "agent_session") return false;
      if (here(link)) await store([link]);
      return true;
    },

    async refreshSession(sessionId) {
      const links = sessionLinks().filter((l) => l.ref.sessionId === sessionId.toLowerCase());
      if (links.length) await store(links);
    },

    async end(link) {
      const open = async () => {
        const found = await reader.processes(link.ref);
        // Never this server, whatever a stale session file says.
        return { ...found, pids: found.pids.filter((pid) => pid !== process.pid) };
      };
      const probe = deps.probe ?? systemProcessProbe;
      const first = await open();
      if (first.pids.length === 0) return first.inApp ? "in_app" : "not_running";
      for (const force of [false, true]) {
        for (const pid of first.pids) probe.end(pid, force);
        for (let waited = 0; waited < END_GRACE_MS; waited += END_LOOK_MS) {
          if (!first.pids.some((pid) => probe.isAlive(pid))) return "stopped";
          await new Promise((resolve) => setTimeout(resolve, END_LOOK_MS));
        }
      }
      return first.pids.some((pid) => probe.isAlive(pid)) ? "still_running" : "stopped";
    },

    resumeCommand(linkId, mode) {
      const { link, ref } = sessionOf(linkId, mode);
      const { resolved, host: h } = terminal();
      if (!here(link)) {
        throw elsewhere(ref);
      }
      return { command: copyFor(resolved, h, ref, mode), cwd: ref.cwd };
    },

    async resume(linkId, input) {
      const { mode, force } = ResumeSessionInputSchema.parse(input);
      const { link, ref } = sessionOf(linkId, mode);
      const moved = deps.movedAway?.(link);
      if (moved) throw new AppError("CONFLICT", moved);
      if (!here(link)) throw elsewhere(ref);
      if (!isDirectory(ref.cwd)) throw new AppError("VALIDATION", `The session's folder no longer exists: ${ref.cwd}`);
      // An app can run agy with a folder of its own (T3 Code can), where this machine's agy doesn't look: it would only
      // say the conversation isn't there.
      const owner = ref.harness === "antigravity" ? antigravityConversationOwner(deps.dirs, ref.sessionId) : "cli";
      if (owner === "app") {
        throw new AppError(
          "VALIDATION",
          "agy can't reopen this Antigravity conversation: it ran in the Antigravity app. Open it in the Antigravity app.",
        );
      }
      if (owner === null) {
        throw new AppError(
          "VALIDATION",
          `agy can't reopen this Antigravity conversation: it isn't in ${deps.dirs.antigravityDir}. It ran in another app, such as T3 Code; open it there.`,
        );
      }
      // Check now rather than trust the last poll: opening a running session twice makes two writers on one history.
      const snapshot = (await store([link])).get(sessionKey(ref));
      const { resolved, error, host: h } = terminal();
      const command = copyFor(resolved, h, ref, mode);
      if (mode === "resume" && !force && isRunningSession(snapshot?.status)) {
        // A session the board started in a named window is still there: bring that window back instead of asking.
        if (link.window && resolved?.focus && (await focusWindow(resolved, link.window, ref.cwd, h))) {
          return { launched: true, focused: true, command, error: null };
        }
        throw new AppError("CONFLICT", "The session is still running", snapshot);
      }
      if (!resolved) return { launched: false, command, error };
      const exe = argvFor(ref, mode)[0]!;
      // cmd reads a quoted first word as the whole line's quotes and strips them, breaking the rest.
      if (resolved.shell === "cmd" && /\s/.test(exe)) {
        return { launched: false, command, error: `Command Prompt can't start a CLI whose path has spaces (${exe})` };
      }
      // A board-started session resumes into its task's window, so bringing that window back keeps finding it. A
      // fork is a new session, opened wherever the setting says.
      const window = mode === "resume" && link.window && resolved.focus ? link.window : undefined;
      let spec: LaunchSpec;
      try {
        spec = resolved.launch(argvFor(ref, mode), ref.cwd, window ? { window } : {});
      } catch (launchError) {
        // A folder this terminal can't be given safely: the user can still run the command by hand.
        return { launched: false, command, error: messageOf(launchError) };
      }
      try {
        await spawnFn(spec);
        // Resumed in a terminal that has no named window: the old window no longer holds the session.
        if (mode === "resume" && link.window && !window) deps.services().links.setWindow(link.id, null);
        return { launched: true, command, error: null };
      } catch (spawnError) {
        log.warn(`[sessions] couldn't start ${displayLaunch(spec, h.platform)}: ${messageOf(spawnError)}`);
        return { launched: false, command, error: `Couldn't start ${resolved.label}: ${messageOf(spawnError)}` };
      }
    },

    terminalInfo() {
      const { resolved, error, host: h } = terminal();
      let autoLabel: string;
      try {
        autoLabel = resolveTerminal({ kind: "auto" }, h).label;
      } catch (autoError) {
        autoLabel = messageOf(autoError);
      }
      const wt = h.platform === "win32" ? readWtSettings(h) : null;
      const example = resumeArgv({ harness: "claude-code", sessionId: EXAMPLE_SESSION_ID }, "resume");
      let preview: string | null = null;
      let previewError = error;
      if (resolved) {
        try {
          preview = displayLaunch(resolved.launch(example, deps.userHome), h.platform);
        } catch (launchError) {
          previewError = messageOf(launchError);
        }
      }
      return {
        platform: h.platform,
        autoLabel,
        profiles: (wt?.profiles ?? []).map(({ guid, name, shell }) => ({ guid, name, shell })),
        defaultProfile: wt?.defaultProfile ?? null,
        preview,
        error: previewError,
      };
    },

    start() {
      leaveTimer ??= timers.every("agent sessions poll", SESSION_INTERVAL_MS, () => {
        if (deps.always || deps.bus.size > 0) void track("agent sessions poll", pollLive);
      });
    },

    stop() {
      leaveTimer?.();
      leaveTimer = null;
    },
  };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
