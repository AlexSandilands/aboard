import type { UsageService } from "../services/usage.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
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
  type MachineRoute,
  type ResumeCommand,
  type ResumeMode,
  type ResumeResult,
  type ResumeSessionInput,
  type TaskLink,
  type TerminalInfo,
  assertNever,
} from "@repo/contracts";
import { z } from "zod";
import type { EventBus } from "../bus.ts";
import { AppError } from "../errors.ts";
import type { SailService } from "../services/sail.ts";
import type { LinksService, SettingsService } from "../services/types.ts";
import { readAntigravityState } from "./antigravityState.ts";
import { createTitleReader, tidy } from "./claudeSessionTitle.ts";
import { spawnSsh, type SpawnSsh } from "./fleet/ssh.ts";
import {
  noSshRoute,
  remotePreflight,
  remoteSessionArgv,
  remoteSessionScript,
  runnerPortOf,
  sshRouteOf,
  tmuxSessionName,
} from "./remoteTerminal.ts";
import { canonicalPath, isInside } from "../sail/worktrees.ts";
import { endProcess } from "./processTree.ts";
import { messageOf } from "./util.ts";
import { track } from "./loopMonitor.ts";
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
} from "./terminal.ts";
import type { Logger } from "./util.ts";

// Live status of linked Claude Code, Copilot CLI, Antigravity and Codex sessions, read from the files each harness
// keeps while a session runs. No format is documented, so anything unexpected reads as "unknown" rather than as a
// guess.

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
   * The inodes of the files a process whose name starts with `command` holds a lock on now, each with the pids that
   * hold it. Null where the board can't tell (only Linux's /proc/locks is read), so a session known only by a lock it
   * holds reads as unknown there.
   */
  lockHolders(command: string): LockHolders | null;
  /** Whether a process whose name starts with `command` is this pid's parent, or its parent's, and so on. */
  descendsFrom(pid: number, command: string): boolean;
  /** The folder the process runs in; null where the board can't tell (only Linux's /proc is read). */
  cwd(pid: number): string | null;
  /** Ends the process and what it started: asked first, or by force. */
  end(pid: number, force: boolean): void;
}

/** Locked inodes, each with the pids that hold a lock on it. */
export type LockHolders = ReadonlyMap<number, readonly number[]>;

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

/** Sessions run by an app on the Agent SDK (T3 Code) say `sdk-ts`, `sdk-py` and so on; the CLI says `cli`. */
const inApp = (entrypoint: string | undefined): boolean => entrypoint?.startsWith("sdk") ?? false;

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
}): SessionStatusReader {
  const now = deps.now ?? Date.now;
  // `${pid}:${procStart}` → whether that pid's process is the one that wrote the file, and when we checked.
  const verified = new Map<string, { same: boolean; at: number }>();
  const titles = createTitleReader(deps.dirs.claudeDir);

  /** Drops session files whose pid now belongs to another process. */
  const sameProcess = async (sessions: ClaudeSessionFile[]): Promise<ClaudeSessionFile[]> => {
    const key = (s: ClaudeSessionFile) => `${s.pid}:${s.procStart}`;
    const stale = sessions.filter((s) => {
      const hit = s.procStart ? verified.get(key(s)) : undefined;
      return s.procStart && (!hit || now() - hit.at > START_TIME_TTL_MS);
    });
    if (stale.length) {
      const starts = await deps.probe.startTimes([...new Set(stale.map((s) => s.pid))]).catch(() => null);
      for (const s of stale) {
        const start = starts?.get(s.pid);
        verified.set(key(s), { same: start === undefined || start === s.procStart, at: now() });
      }
    }
    for (const k of verified.keys()) if (!sessions.some((s) => key(s) === k)) verified.delete(k);
    return sessions.filter((s) => !s.procStart || verified.get(key(s))?.same !== false);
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
        const statuses = new Set(mine.map((s) => claudeRunStatus(s.status)));
        const status = statuses.has("busy") ? "busy" : statuses.has("idle") ? "idle" : "running";
        const title = titleOf(ref, mine);
        out.set(sessionKey(ref), { status, inApp: mine.some((s) => inApp(s.entrypoint)), ...(title ? { title } : {}) });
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

  /**
   * A session known by a lock file its process holds while it has the session open. Matched by inode, and not device:
   * /proc/locks names the filesystem's device, which on btrfs isn't the one stat gives. No file means the harness
   * hasn't the session open here, unless the harness isn't where we look at all (no folder).
   */
  const heldLock = (
    dir: string,
    file: string,
    locked: LockHolders | null,
    heldInApp: (pids: readonly number[]) => boolean = () => false,
  ): AgentSessionSnapshot => {
    if (!locked) return SNAPSHOT_UNKNOWN;
    let inode: number;
    try {
      inode = statSync(join(dir, file)).ino;
    } catch {
      return isDirectory(dir) ? SNAPSHOT_NOT_RUNNING : SNAPSHOT_UNKNOWN;
    }
    const holders = locked.get(inode);
    return holders ? { status: "running", inApp: heldInApp(holders) } : SNAPSHOT_NOT_RUNNING;
  };

  /**
   * `<antigravityDir>/presence/<id>.lock`: agy holds a lock on it while the conversation is open and leaves the file
   * when it exits (agy 1.5.19), so only a lock agy holds says it runs. While it does, agy's own SQLite files say
   * whether it is working, idle or waiting on the user (antigravityState.ts); they aren't read otherwise, since a
   * killed agy leaves them saying it works. Files that don't read as expected leave it at running.
   */
  const antigravity = (ref: AgentSessionRef, locked: LockHolders | null): AgentSessionSnapshot => {
    // The desktop app holds no lock on an open, idle conversation (2.36.0), so its presence files can't say it runs.
    if (antigravityConversationOwner(deps.dirs, ref.sessionId) === "app") return SNAPSHOT_UNKNOWN;
    const held = heldLock(join(deps.dirs.antigravityDir, "presence"), `${ref.sessionId}.lock`, locked);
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
   */
  const codex = (ref: AgentSessionRef, locked: LockHolders | null): AgentSessionSnapshot =>
    heldLock(join(deps.dirs.codexHome, "thread-writer-locks"), `${ref.sessionId}.lock`, locked, (pids) =>
      pids.some((pid) => deps.probe.descendsFrom(pid, T3_PROCESS)),
    );

  const lockPids = (dir: string, file: string, command: string): number[] => {
    try {
      return [...(deps.probe.lockHolders(command)?.get(statSync(join(dir, file)).ino) ?? [])];
    } catch {
      return [];
    }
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
          : ref.harness === "codex"
            ? lockPids(
                join(deps.dirs.codexHome, "thread-writer-locks"),
                `${ref.sessionId}.lock`,
                AGENT_HARNESSES.codex.cli,
              )
            : lockPids(
                join(deps.dirs.antigravityDir, "presence"),
                `${ref.sessionId}.lock`,
                AGENT_HARNESSES.antigravity.cli,
              );
      // A Codex process may be an app's server, which has other sessions open too: only one that runs in the session's
      // own folder is the session's.
      const own = held.filter((pid) => {
        if (deps.probe.descendsFrom(pid, T3_PROCESS)) return false;
        const cwd = deps.probe.cwd(pid);
        if (cwd === null) return ref.harness === "copilot-cli";
        return isInside(canonicalPath(cwd), canonicalPath(ref.cwd));
      });
      return { pids: own, inApp: own.length < held.length };
    },
    async read(refs) {
      const out = new Map<string, AgentSessionSnapshot>();
      await claude(
        refs.filter((r) => r.harness === "claude-code"),
        out,
      );
      // Read once per poll for each CLI, and only when there is a session of its to look for.
      let agyLocked: LockHolders | null | undefined;
      let codexLocked: LockHolders | null | undefined;
      for (const ref of refs) {
        switch (ref.harness) {
          case "claude-code":
            break;
          case "copilot-cli":
            out.set(sessionKey(ref), copilot(ref));
            break;
          case "antigravity":
            // agy holds its lock itself (a FLOCK under its own pid, agy 1.5.19).
            if (agyLocked === undefined) agyLocked = deps.probe.lockHolders(AGENT_HARNESSES.antigravity.cli);
            out.set(sessionKey(ref), antigravity(ref, agyLocked));
            break;
          case "codex":
            // Every holder seen, the ChatGPT app's bundled Codex included, is named `codex` (codex-cli 0.172.0).
            if (codexLocked === undefined) codexLocked = deps.probe.lockHolders(AGENT_HARNESSES.codex.cli);
            out.set(sessionKey(ref), codex(ref, codexLocked));
            break;
          default:
            assertNever(ref.harness, "harness");
        }
      }
      return out;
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
 * a file by its inode alone (see `heldLock` in the session reader), so the holder's name keeps another program's lock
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

/** The parent's pid from `/proc/<pid>/stat`, whose second field (the name, in parentheses) may hold spaces. */
export function parentPidOf(stat: string): number | null {
  const match = /\)\s+\S+\s+(\d+)/.exec(stat.slice(stat.lastIndexOf(")")));
  return match ? Number(match[1]) : null;
}

function procDescendsFrom(pid: number, command: string): boolean {
  if (process.platform !== "linux") return false;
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

function procLockHolders(command: string): Map<number, number[]> | null {
  if (process.platform !== "linux") return null;
  let text: string;
  try {
    text = readFileSync("/proc/locks", "utf8");
  } catch {
    return null;
  }
  return lockHoldersOf(parseProcLocks(text), command, procName);
}

export const systemProcessProbe: ProcessProbe = {
  isAlive: isPidAlive,
  startTimes: (pids) => (process.platform === "win32" && pids.length ? windowsStartTimes(pids) : Promise.resolve(null)),
  lockHolders: procLockHolders,
  descendsFrom: procDescendsFrom,
  cwd: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  },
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
   * Why a session can't be opened again because its task has moved to another machine since (#234); null when it can.
   * A board's: a runner holds only the tasks it was given.
   */
  movedAway?: (link: SessionLink) => string | null;
  /** Poll with no browser connected: a runner has none, and its board shows what it reads. */
  always?: boolean;
  /**
   * A connected machine by its instance id: its name and routes, for opening a session that lives there over ssh. Null
   * for a machine this board isn't connected to. A runner has none.
   */
  machine?: (instanceId: string) => { id: string; name: string; routes: MachineRoute[] } | null;
  /** Runs `ssh` to ask a machine whether a session can open there. */
  spawnSsh?: SpawnSsh;
  probe?: ProcessProbe;
  host?: () => TerminalHost;
  spawn?: SpawnTerminal;
  log?: Logger;
}): AgentSessionsIntegration {
  const reader = createSessionStatusReader({ dirs: deps.dirs, probe: deps.probe ?? systemProcessProbe });
  const host = deps.host ?? systemTerminalHost;
  const spawnFn = deps.spawn ?? spawnTerminal;
  const log = deps.log ?? console;
  let polling: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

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
   */
  const read = async (
    refs: readonly AgentSessionRef[],
  ): Promise<Map<string, { snapshot: AgentSessionSnapshot; going: boolean }>> => {
    const s = deps.services();
    const runs = new Map(
      refs.flatMap((ref) => {
        const run = s.sail.runForSession(ref.sessionId);
        // A terminal run ends once its session opens, which then goes on in its terminal: its files say how it is.
        return run && run.runner !== "terminal" ? [[sessionKey(ref), run] as const] : [];
      }),
    );
    const files = await reader.read(
      refs.filter((ref) => !runIsGoing(runs.get(sessionKey(ref)) ?? { status: "succeeded" })),
    );
    const out = new Map<string, { snapshot: AgentSessionSnapshot; going: boolean }>();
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
      if (snapshot) out.set(key, { snapshot, going: !!run && runIsGoing(run) });
    }
    return out;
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

  /**
   * How a session on a connected machine opens from here: ssh to the machine, then tmux there. Resuming attaches to
   * the session's tmux session when it is open, and makes it otherwise; a fork is a new session, in a tmux session of
   * its own. Throws with what to do when the board can't reach the machine with ssh.
   */
  const onMachine = (ref: AgentSessionRef, mode: ResumeMode) => {
    const name = ref.machine?.name ?? "another machine";
    const machine = ref.machine ? deps.machine?.(ref.machine.id) : null;
    if (!machine) {
      throw new AppError(
        "CONFLICT",
        `This session ran on ${name}, which this board isn't connected to, so it can't be opened from here. Open it there.`,
      );
    }
    const route = sshRouteOf(machine.routes);
    if (!route) throw noSshRoute(machine);
    // The name the machine recorded when the board opened it there (a Codex session's isn't its id's). A fork is a new
    // session in a tmux session of its own: where the CLI can fork into an id it is given, the board picks it and names
    // the tmux session from it, which is the name opening the fork's own link falls back to, so nothing is recorded.
    const forkId = mode === "fork" && AGENT_HARNESSES[ref.harness].forkIntoArgs ? randomUUID() : undefined;
    const tmuxName =
      mode === "fork" ? tmuxSessionName(forkId ?? randomUUID()) : (ref.tmux ?? tmuxSessionName(ref.sessionId));
    // The machine's own CLI, on its PATH: the path set here is this machine's.
    const argv = resumeArgv(ref, mode, forkId);
    const script = remoteSessionScript({
      cwd: ref.cwd,
      argv,
      tmuxName,
      mcpUrl: `http://127.0.0.1:${runnerPortOf(machine.routes)}/mcp`,
    });
    return { machine, route, tmuxName, argv, command: remoteSessionArgv(route, script) };
  };

  const resumeOnMachine = async (
    link: SessionLink,
    ref: AgentSessionRef,
    mode: ResumeMode,
    force: boolean,
  ): Promise<ResumeResult> => {
    const there = onMachine(ref, mode);
    const { resolved, error, host: h } = terminal();
    const command = copyCommand(resolved?.shell ?? defaultShell(h.platform), there.command, deps.userHome);
    const { open } = await remotePreflight(deps.spawnSsh ?? spawnSsh, there.machine, there.route, {
      cwd: ref.cwd,
      harness: ref.harness,
      exe: there.argv[0]!,
      tmuxName: there.tmuxName,
    });
    // Open in its tmux session: attaching shows it, and is no second writer. Running outside tmux (a headless run, or
    // a session started on the machine itself) is asked about as a running session here is.
    if (mode === "resume" && !force && !open && isRunningSession(link.snapshot?.status)) {
      throw new AppError("CONFLICT", "The session is still running", link.snapshot);
    }
    if (!resolved) return { launched: false, command, error };
    let spec: LaunchSpec;
    try {
      spec = resolved.launch(there.command, deps.userHome);
    } catch (launchError) {
      return { launched: false, command, error: messageOf(launchError) };
    }
    try {
      await spawnFn(spec);
      return { launched: true, command, error: null };
    } catch (spawnError) {
      log.warn(`[sessions] couldn't start ${displayLaunch(spec, h.platform)}: ${messageOf(spawnError)}`);
      return { launched: false, command, error: `Couldn't start ${resolved.label}: ${messageOf(spawnError)}` };
    }
  };

  return {
    pollLive,

    async statusOf(refs) {
      return new Map([...(await read(refs))].map(([key, { snapshot }]) => [key, snapshot]));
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
        const shell = resolved?.shell ?? defaultShell(h.platform);
        return { command: copyCommand(shell, onMachine(ref, mode).command, deps.userHome), cwd: deps.userHome };
      }
      return { command: copyFor(resolved, h, ref, mode), cwd: ref.cwd };
    },

    async resume(linkId, input) {
      const { mode, force } = ResumeSessionInputSchema.parse(input);
      const { link, ref } = sessionOf(linkId, mode);
      const moved = deps.movedAway?.(link);
      if (moved) throw new AppError("CONFLICT", moved);
      if (!here(link)) return resumeOnMachine(link, ref, mode, force);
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
      if (timer) return;
      timer = setInterval(() => {
        if (deps.always || deps.bus.size > 0) void track("agent sessions poll", pollLive);
      }, SESSION_INTERVAL_MS).unref();
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = null;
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
