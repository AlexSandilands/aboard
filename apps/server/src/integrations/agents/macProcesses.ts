import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentHarness } from "@repo/contracts";
import type { LockHolders, ProcessAbout, ProcessProbe } from "./agentSessions.ts";
import { readLocks, unlessMissing, type ReadLocks } from "./lockReads.ts";

// What macOS says of the processes behind CLI sessions, which has no /proc: `lsof` for who has a file open and the
// folder a process runs in, `ps` for its parent, start time, name and arguments. A call that fails or takes too long rejects, so
// that it is never read as "nobody has it open".

export interface ToolResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a system tool to its end; rejects when it can't start, is killed or outlives the time limit. */
export type RunTool = (exe: string, args: readonly string[], env: Record<string, string>) => Promise<ToolResult>;

const LSOF = "/usr/sbin/lsof";
const PS = "/bin/ps";
/** Without a UTF-8 locale, which a service has none of, lsof writes `é` in a path as `\xc3\xa9`. */
const LSOF_ENV = { LC_ALL: "en_US.UTF-8" };
/** The start times in English and in UTC, whatever the user's settings: no hour comes twice there. */
const PS_ENV = { LC_ALL: "C", TZ: "UTC" };

/** Both answer in well under a second; one that doesn't is stuck, on a drive that doesn't answer perhaps. */
export const TOOL_TIMEOUT_MS = 5_000;

/**
 * Runs the tools, giving up on one after `timeoutMs` even when it can't be killed (it waits on the disk). While such a
 * one is still there no other is started, so that polls don't pile them up.
 */
export function createToolRunner(timeoutMs = TOOL_TIMEOUT_MS): RunTool {
  const stuck = new Set<string>();
  return (exe, args, env) =>
    new Promise((resolve, reject) => {
      if (stuck.has(exe)) return reject(new Error(`${basename(exe)} still hangs from an earlier call`));
      const child = execFile(exe, [...args], { env, maxBuffer: 8_000_000 }, (error, stdout, stderr) => {
        clearTimeout(timer);
        stuck.delete(exe);
        const code = error ? error.code : 0;
        if (typeof code === "number") resolve({ code, stdout, stderr });
        else reject(error ?? new Error(`${basename(exe)} failed`));
      });
      const timer = setTimeout(() => {
        stuck.add(exe);
        child.kill("SIGKILL");
        reject(new Error(`${basename(exe)} took longer than ${timeoutMs / 1000}s`));
      }, timeoutMs);
    });
}

/** The pids behind each path in what `lsof -F pn` printed: a `p` line for a process, then an `n` line for each file. */
export function parseLsof(stdout: string): Map<string, number[]> {
  const holders = new Map<string, number[]>();
  let pid: number | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null) {
      const pids = holders.get(line.slice(1));
      if (!pids) holders.set(line.slice(1), [pid]);
      else if (!pids.includes(pid)) pids.push(pid);
    }
  }
  return holders;
}

export interface PsRow {
  ppid: number;
  startedAt: number | null;
  name: string;
}

/** `ps -axo pid=,ppid=,lstart=,comm=` in the C locale and UTC, whose last column is a path or a name, spaces and all. */
export function parsePs(stdout: string): Map<number, PsRow> {
  const rows = new Map<number, PsRow>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+\S+\s+(\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const startedAt = Date.parse(`${match[3]} UTC`);
    rows.set(Number(match[1]), {
      ppid: Number(match[2]),
      startedAt: Number.isNaN(startedAt) ? null : startedAt,
      name: basename(match[4]!),
    });
  }
  return rows;
}

/** T3 Code's server is `t3` on macOS, and its desktop app `T3 Code (<channel>)`; `t3code` as on Linux, to be safe. */
const isT3 = (name: string): boolean => name === "t3" || name.startsWith("T3 Code") || name.startsWith("t3code");

/**
 * Each CLI's program, by its whole name: a stop goes by it, and `codex-monitor` isn't Codex. Homebrew's `agy` starts
 * `antigravity`.
 */
const CLIS: ReadonlyMap<string, AgentHarness> = new Map([
  ["codex", "codex"],
  ["agy", "antigravity"],
  ["antigravity", "antigravity"],
]);

function underT3(pid: number, rows: ReadonlyMap<number, PsRow>): boolean {
  const seen = new Set<number>();
  for (let row = rows.get(pid); row && !seen.has(row.ppid); row = rows.get(row.ppid)) {
    seen.add(row.ppid);
    const parent = rows.get(row.ppid);
    if (parent && isT3(parent.name)) return true;
  }
  return false;
}

/** lsof exits with 1 when any of the files isn't open, and says so of one deleted since it was listed: both answers. */
const answered = ({ code, stderr }: ToolResult): boolean =>
  code === 0 ||
  (code === 1 &&
    stderr
      .split("\n")
      .every((line) => !line.trim() || /^lsof: status error on .*: No such file or directory$/.test(line)));

const failed = (tool: string, { code, stderr }: ToolResult): Error =>
  new Error(`${tool} exited with ${code}: ${stderr.trim().slice(0, 200)}`);

export function createMacProbe(
  run: RunTool,
  read: ReadLocks = readLocks,
): Pick<ProcessProbe, "lockHolders" | "about" | "cwd" | "args"> {
  return {
    async lockHolders(files): Promise<LockHolders> {
      // lsof names a file by its real path, whichever way it was asked for.
      const asked = new Map<string, string>();
      for (const dir of new Set(files.map(({ path }) => dirname(path)))) {
        await read(async () => {
          const real = await unlessMissing(realpath(dir));
          if (real === null) return;
          for (const { path } of files) {
            // Nobody has a file open that isn't there, and lsof fails when it is asked only about such.
            if (dirname(path) === dir && (await unlessMissing(stat(path)))) asked.set(join(real, basename(path)), path);
          }
        });
      }
      const holders = new Map<string, number[]>();
      if (asked.size === 0) return holders;
      const result = await run(LSOF, ["-w", "-F", "pn", "--", ...asked.keys()], LSOF_ENV);
      if (!answered(result)) throw failed("lsof", result);
      for (const [real, pids] of parseLsof(result.stdout)) {
        const path = asked.get(real);
        // One of the files is open under a name we can't place, so none of the others can be called closed.
        if (path === undefined) throw new Error(`lsof named a file it wasn't asked for: ${real}`);
        holders.set(path, pids);
      }
      return holders;
    },

    async about(pids) {
      const about = new Map<number, ProcessAbout>();
      if (pids.length === 0) return about;
      const result = await run(PS, ["-axo", "pid=,ppid=,lstart=,comm="], PS_ENV);
      const rows = parsePs(result.stdout);
      if (result.code !== 0 || rows.size === 0) throw failed("ps", result);
      for (const pid of pids)
        about.set(pid, {
          underT3: underT3(pid, rows),
          startedAt: rows.get(pid)?.startedAt ?? null,
          cli: CLIS.get(rows.get(pid)?.name ?? "") ?? null,
        });
      return about;
    },

    // Both exit with 1 and say nothing of a process that is gone.
    async cwd(pid) {
      const result = await run(LSOF, ["-w", "-a", "-d", "cwd", "-F", "pn", "-p", String(pid)], LSOF_ENV);
      if (!answered(result)) throw failed("lsof", result);
      return [...parseLsof(result.stdout).keys()][0] ?? null;
    },

    async args(pid) {
      const result = await run(PS, ["-ww", "-o", "command=", "-p", String(pid)], PS_ENV);
      if (!answered(result)) throw failed("ps", result);
      const line = result.stdout.trim();
      return line ? line.split(/\s+/) : null;
    },
  };
}
