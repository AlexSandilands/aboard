import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { childEnvironment } from "../childEnv.ts";
import { killTree, liveGroups, POSIX_GROUPS } from "../processTree.ts";
import { claudeRunUsage, type RunModelUsage } from "../usage/runUsage.ts";

// Running Claude Code headless (`claude -p`): finding the executable, spawning it on every platform, and reading
// its JSON result. Shared by the board's reviewer, the issue import and Sail's headless runs.

export const VERSION_TIMEOUT_MS = 15_000;

/**
 * Resolves a command name to an executable path the way the shell would, so it can be spawned without a shell
 * (no quoting of the JSON schema argument, no command injection). An absolute path is returned as given when it exists;
 * a relative one, set by the user or found through a relative PATH entry, is made absolute from the server's folder,
 * where it was looked up: spawned as it is, it would name a file in the run's own folder, which a checkout can supply.
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  // On Windows an extension is tried before the bare name: npm puts an extensionless shell script beside its
  // `.cmd` shim, and only the shim can be spawned.
  const exts = platform === "win32" ? [...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean), ""] : [""];
  const candidates = (base: string) => exts.map((ext) => base + ext);
  const absolute = (path: string) => (isAbsolute(path) ? path : resolvePath(path));
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    const found = candidates(command).find((c) => existsSync(c));
    return found ? absolute(found) : null;
  }
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    const found = candidates(join(dir, command)).find((c) => existsSync(c));
    if (found) return absolute(found);
  }
  return null;
}

// Adapted from cross-spawn 7.1.2 (the batch file half of lib/util/escape.js, MIT, see NOTICE). cmd.exe reads the
// arguments twice, here and where the shim expands `%*`, so nothing relies on `^`, which the first read uses up:
// double quotes keep every other metacharacter literal in both.

/**
 * `%VAR%` is expanded inside quotes too, and `^` doesn't stop it. `%cd:~,%` is an empty piece of the current folder:
 * put after each `%`, it leaves that `%` with no name to expand.
 */
const escapePercent = (text: string): string => text.replaceAll("%", "%%cd:~,%");

/** cmd.exe ends the command at a line break, quoted or not, and has no escape for one. */
function refuseLineBreaks(text: string): void {
  if (/[\r\n]/.test(text)) throw new Error("A command run through cmd.exe can't have a line break in its arguments");
}

function escapeCmdArgument(arg: string): string {
  refuseLineBreaks(arg);
  // For the program's own argv parser: a quote is doubled, which keeps cmd.exe's quoting balanced where `\"` wouldn't,
  // and the backslashes before a quote, the closing one included, are doubled so they don't escape it. This needs a
  // program that reads `""` inside quotes as one quote and stays inside them, as node and the claude.exe behind npm's
  // shim do; Go's parser, for one, ends the quoted part there.
  let quoted = "";
  let backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    quoted += "\\".repeat(char === '"' ? backslashes * 2 : backslashes) + (char === '"' ? '""' : char);
    backslashes = 0;
  }
  return escapePercent(`"${quoted}${"\\".repeat(backslashes * 2)}"`);
}

/** The program is quoted as it is: a Windows path can't hold a quote, and a backslash is only a separator to cmd.exe. */
function escapeCmdProgram(exe: string): string {
  refuseLineBreaks(exe);
  return escapePercent(`"${exe.replaceAll('"', "")}"`);
}

/**
 * `cmd.exe` arguments that run the `.cmd` or `.bat` file `exe` with `args` verbatim, spaces and quotes included.
 * Throws when one holds a line break. `/e:on` and `/v:off` go before what the registry says: `%cd:~,%` needs
 * command extensions, and delayed expansion would expand `!VAR!`.
 */
export function cmdShimArgs(exe: string, args: readonly string[]): string[] {
  const line = [escapeCmdProgram(exe), ...args.map(escapeCmdArgument)].join(" ");
  return ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`];
}

const formatDuration = (ms: number): string =>
  ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawns a CLI with piped stdio: through cmd.exe for a .cmd/.bat shim (an npm-installed CLI), which needs its own
 * quoting, else directly in its own process group on POSIX. The group is registered in `liveGroups`; the caller
 * removes it once the process has exited. Without an env it gets the server's, less the board's own variables.
 */
export function spawnCli(
  exe: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
): { child: ChildProcessWithoutNullStreams; group: number | undefined } {
  const env = opts.env ?? childEnvironment();
  const child = /\.(cmd|bat)$/i.test(exe)
    ? spawn(process.env.ComSpec ?? "cmd.exe", cmdShimArgs(exe, args), {
        cwd: opts.cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
    : spawn(exe, args, { cwd: opts.cwd, env, windowsHide: true, detached: POSIX_GROUPS });
  const group = POSIX_GROUPS ? child.pid : undefined;
  if (group !== undefined) liveGroups.add(group);
  return { child, group };
}

/** What an aborted job rejects with: the signal's reason when it is an error. */
const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error("The run was stopped");

/** Runs a CLI to its end with `input` on stdin, for its exit code and output. Rejects on a timeout or abort. */
export function runCli(
  exe: string,
  args: string[],
  opts: {
    cwd?: string;
    input?: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    label?: string;
    onStdoutLine?: (line: string) => void;
    signal?: AbortSignal;
  },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const { signal } = opts;
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const { child, group } = spawnCli(exe, args, opts);
    let stdout = "";
    let stderr = "";
    // What came after the last newline, for onStdoutLine.
    let partial = "";
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`${opts.label ?? "Claude Code"} didn't finish within ${formatDuration(opts.timeoutMs)}`));
    }, opts.timeoutMs);
    const aborted = () => {
      killTree(child);
      reject(abortReason(signal!));
    };
    signal?.addEventListener("abort", aborted, { once: true });
    const settled = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      if (group !== undefined) liveGroups.delete(group);
    };
    const decoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk: Buffer) => {
      const text = decoder.write(chunk);
      stdout += text;
      if (!opts.onStdoutLine) return;
      const lines = (partial + text).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) opts.onStdoutLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => {
      settled();
      reject(error);
    });
    child.on("close", (code) => {
      settled();
      if (partial) opts.onStdoutLine?.(partial);
      resolve({ code, stdout, stderr });
    });
    // A CLI that ends without reading its stdin must not take the server down with EPIPE; its exit code says what happened.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}

const CliResult = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  session_id: z.string().optional(),
  total_cost_usd: z.number().optional(),
  structured_output: z.unknown().optional(),
});

/** The result line of `--output-format json` stdout. */
export interface ClaudeResult {
  isError: boolean;
  /** "success", or why the run stopped, e.g. "error_max_budget_usd". */
  subtype: string | null;
  /** The agent's final message. */
  result: string | null;
  sessionId: string | null;
  costUsd: number | null;
  structuredOutput: unknown;
  /** Tokens by model, from the result's modelUsage (runUsage.ts). */
  usage: RunModelUsage[];
}

/** Reads the result line (the last one: the CLI may print warnings first). Throws when there is none. */
export function readClaudeResult(stdout: string): ClaudeResult {
  let json: unknown;
  try {
    json = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? "");
  } catch {
    throw new Error(`Claude Code returned no JSON result: ${stdout.trim().slice(0, 200) || "(empty output)"}`);
  }
  const parsed = CliResult.safeParse(json);
  if (!parsed.success) throw new Error("Claude Code's result didn't match the expected shape");
  const out = parsed.data;
  return {
    isError: out.is_error ?? false,
    subtype: out.subtype ?? null,
    result: out.result ?? null,
    sessionId: out.session_id ?? null,
    costUsd: out.total_cost_usd ?? null,
    structuredOutput: out.structured_output,
    usage: claudeRunUsage(json),
  };
}

/** An error's own text is cut here: an HTML error page can be long. */
const MAX_FAILURE_TEXT = 500;

/**
 * Why a run failed, in words: the subtype ("error max budget usd") or the CLI's own message. A run that ended on an
 * error with text (an API error such as a 403) says that text, which tells more than its subtype; the limits
 * (`error_max_*`) keep theirs, as the result then is only the agent's last words.
 */
export const claudeFailure = (out: ClaudeResult, what: string): string => {
  const reason = out.subtype && out.subtype !== "success" ? out.subtype.replace(/_/g, " ") : null;
  const text = out.isError && !out.subtype?.startsWith("error_max_") ? out.result?.trim() : null;
  if (text) {
    const clipped = text.length > MAX_FAILURE_TEXT ? `${text.slice(0, MAX_FAILURE_TEXT)}…` : text;
    return reason ? `${clipped} (${reason})` : clipped;
  }
  return reason ?? out.result ?? `no ${what} result returned`;
};

/**
 * Parses `--output-format json` stdout into the structured output (checked against `schema`) and its cost.
 * Throws with the CLI's own message when it didn't produce one. `what` names the job in that message.
 */
export function parseClaudeOutput<T>(
  stdout: string,
  schema: z.ZodType<T>,
  what: string,
): { output: T; costUsd: number | null; usage: RunModelUsage[] } {
  const out = readClaudeResult(stdout);
  if (out.isError || out.structuredOutput === undefined) {
    throw new Error(`Claude Code's ${what} failed: ${claudeFailure(out, what)}`);
  }
  const output = schema.safeParse(out.structuredOutput);
  if (!output.success) throw new Error("Claude Code's result didn't match the expected shape");
  return { output: output.data, costUsd: out.costUsd, usage: out.usage };
}

export interface ClaudeJob {
  /** The CLI to run; null looks up `command` on PATH. */
  cli: string | null;
  /** The CLI's name on PATH, and how errors name it: `claude` and "Claude Code" unless given. */
  command?: string;
  label?: string;
  /** Each line of stdout as it comes, for a run that learns its session id as it goes. */
  onStdoutLine?: (line: string) => void;
  cwd: string;
  /** Goes over stdin, which has no length limit unlike the command line. */
  prompt: string;
  args: string[];
  timeoutMs: number;
  /** Replaces the environment (build it with childEnvironment); defaults to the server's, less the board's own. */
  env?: NodeJS.ProcessEnv;
  /** Ends the CLI and what it started when aborted, rejecting with the signal's reason. */
  signal?: AbortSignal;
}

export const cliPath = (cli: string | null, command = "claude", label = "Claude Code"): string => {
  const exe = resolveExecutable(cli?.trim() || command);
  if (!exe) throw new Error(cli ? `${label} CLI not found at ${cli}` : `${label} CLI (${command}) not found on PATH`);
  return exe;
};

/** Runs one headless job and returns its stdout. Throws when the CLI can't run or printed nothing. */
export async function runClaude({
  cli,
  command,
  label = "Claude Code",
  cwd,
  prompt,
  args,
  timeoutMs,
  env,
  onStdoutLine,
  signal,
}: ClaudeJob): Promise<string> {
  const result = await runCli(cliPath(cli, command, label), args, {
    cwd,
    input: prompt,
    timeoutMs,
    label,
    ...(env ? { env } : {}),
    ...(onStdoutLine ? { onStdoutLine } : {}),
    ...(signal ? { signal } : {}),
  });
  if (result.stdout.trim()) return result.stdout;
  throw new Error(`${label} exited with code ${result.code}: ${result.stderr.trim().slice(0, 300) || "no output"}`);
}

/** Runs `claude <args>` for its stdout (e.g. `mcp list`). Throws when the CLI can't run or exits non-zero. */
export async function claudeOutput(
  cli: string | null,
  args: string[],
  opts: {
    timeoutMs: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /** Names the CLI in a timeout message; Claude Code when absent. */ label?: string;
    /** The command looked up on PATH when `cli` is null; `claude` when absent. */
    command?: string;
  },
): Promise<string> {
  const result = await runCli(cliPath(cli, opts.command, opts.label), args, opts);
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || `${opts.label ?? "claude"} ${args[0] ?? ""} exited with code ${result.code}`,
    );
  }
  return result.stdout;
}

/**
 * `<exe> --version` for any CLI (Claude Code, Codex, Copilot): the first line it prints. Throws when it can't run.
 * `where` asks it as a run there would start it: a version manager's wrapper picks the CLI by folder and environment.
 */
export async function executableVersion(
  exe: string,
  label?: string,
  where: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const result = await runCli(exe, ["--version"], {
    ...where,
    timeoutMs: VERSION_TIMEOUT_MS,
    ...(label ? { label } : {}),
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `exited with code ${result.code}`);
  return result.stdout.trim().split(/\r?\n/)[0] ?? "";
}
