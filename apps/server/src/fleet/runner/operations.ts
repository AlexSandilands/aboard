import { accessSync, constants, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { delimiter as hostDelimiter, dirname, extname, join } from "node:path";
import {
  CLONE_PROJECT_OPERATION,
  PROJECT_CHECK_STDOUT_MAX,
  PROJECT_CHECK_TIMEOUT_MS,
  PROJECT_CHECKS_OPERATION,
  type CheckToRun,
  type MachineOperationSpec,
  type ObservedCheck,
  type ProjectChecksResult,
} from "@repo/contracts";
import type { z } from "zod";
import { captureProcess } from "../../integrations/captureProcess.ts";
import { redact } from "../../integrations/agents/claudeTranscript.ts";
import { childEnvironment } from "../../integrations/childEnv.ts";
import { AppError } from "../../errors.ts";
import { stackFingerprint } from "../../integrations/git/stackFingerprint.ts";
import { remoteIdentity } from "../shared/repositoryOf.ts";
import type { JobUpdate } from "./jobs.ts";
import { checkCloneTarget, shortenHome, type FolderRules } from "./projectFolders.ts";

// The operations a runner does for its board without a task (docs/features/fleet.md#jobs-without-a-task):
// a project's clone, a prerequisite's fix, a project's checks. The board names one by its id with its arguments, and
// only what is registered here runs: a board never sends a command line. Each feature that needs one adds it to
// MACHINE_OPERATIONS, with its spec in contracts so the board checks the arguments too.

/** How much of a program's interleaved output an operation keeps: the end, where errors usually are. */
export const OPERATION_OUTPUT_TAIL = 8_000;
/** How much of a program's stdout an operation keeps: the start, which is what it parses. */
export const OPERATION_STDOUT_MAX = 64_000;

export interface OperationExec {
  /** Null when it was killed (a timeout, a cancel) or ended by a signal. */
  exitCode: number | null;
  /** The tail of stdout and stderr, interleaved, with secrets taken out. */
  output: string;
  /** The start of stdout, with secrets taken out. */
  stdout: string;
  stdoutTruncated: boolean;
  /** It was stopped at its own `timeoutMs`. */
  timedOut: boolean;
}

export interface OperationContext<Args> {
  /** The arguments, checked against the operation's schema. */
  args: Args;
  /** The machine user's home folder, or this machine's checkout of the project. */
  cwd: string;
  /** Aborts when the board cancels the job or it times out: whatever `exec` started is killed already. */
  signal: AbortSignal;
  /** Reports progress the board reads while the job runs (a clone's percentage, say). */
  update: JobUpdate;
  /**
   * Runs a program (no shell) in `cwd`, or a folder of the operation's choosing, to its end. Its environment is the
   * server's without the board's own variables and inherited git config, with `env` on top, or `env` alone with
   * `cleanEnv`; its output is capped and has secrets taken out.
   */
  /**
   * For an operation that carries a task: resolves while its start lease holds (ADR 0048), throwing `RunAbandonedError`
   * otherwise. Awaited right before the operation starts an agent; `exec` awaits it before each program.
   */
  stillAllowed?: () => Promise<void>;
  exec: (
    exe: string,
    args: string[],
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      /** `env` is the whole environment, not added to the server's. */
      cleanEnv?: boolean;
      stdin?: string;
      onOutput?: (text: string) => void;
      /** Stops this program sooner than the job's own timeout. */
      timeoutMs?: number;
    },
  ) => Promise<OperationExec>;
}

export interface MachineOperation<Args extends z.ZodType = z.ZodType> {
  spec: MachineOperationSpec<Args>;
  /** It runs an agent here: the machine counts one more at work while it goes. */
  agent?: true;
  /** What it does. What it returns is the job's result, and must be JSON. */
  run(ctx: OperationContext<z.infer<Args>>): Promise<unknown>;
}

export const defineOperation = <Args extends z.ZodType>(operation: MachineOperation<Args>): MachineOperation<Args> =>
  operation;

/**
 * The operations this version does, given what they need of the runner, but for the fixes (`fixOperations`, which
 * build on these types) that `createIntegrations` adds.
 */
export function machineOperations(deps: { folders: FolderRules; checks: CheckHost }): readonly MachineOperation[] {
  return [cloneProjectOperation(deps.folders), projectChecksOperation(deps.checks)];
}

/** The last thing git said of its progress ("Receiving objects:  42% (420/1000)"), without what follows it. */
export function cloneProgress(text: string): string | null {
  const line = text
    .split(/[\r\n]+/)
    .map((l) => l.replace(/^remote:\s*/, "").trim())
    .findLast((l) => /\d+%/.test(l));
  return line ? (line.split(",")[0] ?? line).trim() : null;
}

/**
 * `project.clone` (ADR 0019): the one way a project is cloned on a machine, into the folder the user named, from a
 * URL of the same repository over the transports a clone allows. A clone that fails leaves no folder behind.
 */
export function cloneProjectOperation(folders: FolderRules): MachineOperation<typeof CLONE_PROJECT_OPERATION.args> {
  return defineOperation({
    spec: CLONE_PROJECT_OPERATION,
    async run({ args, exec, update, signal }) {
      const target = checkCloneTarget(args.path, folders);
      if (target.error) throw new AppError("VALIDATION", target.error);
      // Only what names this repository on a host: nothing git would read as an option, a path here or a command.
      if (remoteIdentity(args.url) !== args.remote || /^[-\s]|::/.test(args.url)) {
        throw new AppError("VALIDATION", `${args.url} isn't a URL of ${args.remote} this machine can clone`);
      }
      const existed = existsSync(target.folder);
      mkdirSync(dirname(target.folder), { recursive: true });
      let last = 0;
      const result = await exec("git", ["clone", "--progress", "--", args.url, target.folder], {
        cwd: dirname(target.folder),
        env: { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:http:ssh:git" },
        onOutput: (text) => {
          const progress = cloneProgress(text);
          // Once a second is plenty for a line the user reads.
          if (!progress || Date.now() - last < 1_000) return;
          last = Date.now();
          update({ progress });
        },
      }).catch((error: unknown) => {
        if (signal.aborted) removeClone(target.folder, existed);
        throw error;
      });
      if (result.exitCode !== 0) {
        // A clone that stopped halfway would pass for a checkout next time.
        removeClone(target.folder, existed);
        const reason =
          result.output
            .trim()
            .split("\n")
            .at(-1)
            ?.replace(/^fatal:\s*/, "") ?? "git clone failed";
        // Not the machine's own name: the board may call it something else, and shows whose clone this is.
        throw new AppError("CONFLICT", `Couldn't clone ${args.url}: ${reason}`);
      }
      return { path: shortenHome(target.folder, folders.home) };
    },
  });
}

/** Takes away what a failed clone left: the folder it made, or what it put in the empty one the user named. */
function removeClone(folder: string, existed: boolean): void {
  if (!existed) {
    rmSync(folder, { recursive: true, force: true });
    return;
  }
  for (const entry of readdirSync(folder)) rmSync(join(folder, entry), { recursive: true, force: true });
}

/** Runs a program for an operation, killed when `signal` aborts or at `deadline`. */
export function operationExec(
  cwd: string,
  signal: AbortSignal,
  deadline: number,
  stillAllowed?: () => Promise<void>,
): OperationContext<unknown>["exec"] {
  return async (exe, args, opts = {}) => {
    signal.throwIfAborted();
    // A task's operation starts each program only while its start lease holds (ADR 0048).
    await stillAllowed?.();
    signal.throwIfAborted();
    const got = await captureProcess({
      exe,
      args,
      cwd: opts.cwd ?? cwd,
      env: opts.cleanEnv ? (opts.env ?? {}) : childEnvironment(opts.env ?? {}),
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
      ...(opts.onOutput ? { onOutput: opts.onOutput } : {}),
      timeoutMs: Math.max(1, Math.min(opts.timeoutMs ?? Infinity, deadline - Date.now())),
      tail: OPERATION_OUTPUT_TAIL,
      signal,
    });
    // Stopped: the job ends as its signal says, not with what the killed program printed.
    signal.throwIfAborted();
    return {
      exitCode: got.exitCode,
      output: redact(got.output),
      stdout: redact(got.stdout.slice(0, OPERATION_STDOUT_MAX)),
      stdoutTruncated: got.stdoutTruncated || got.stdout.length > OPERATION_STDOUT_MAX,
      timedOut: got.timedOut,
    };
  };
}

// --- A project's checks (docs/features/fleet.md#a-projects-checklist) ---

/** What a project's checks need of the machine: where a session finds programs, and how this OS runs them. */
export interface CheckHost {
  /** A login shell's PATH (createLoginPath). */
  loginPath: () => Promise<string>;
  platform: NodeJS.Platform;
  /** Windows: the extensions a bare name may have (`PATHEXT`), and the shell `.cmd` and `.bat` files need. */
  pathExt?: string;
  comSpec?: string;
  /** How long one check may run; PROJECT_CHECK_TIMEOUT_MS unless a test says less. */
  checkTimeoutMs?: number;
}

/**
 * What a check runs with on top of the server's environment: the login shell's PATH, and nothing that installs or
 * prompts. Corepack would otherwise download the package manager a project pins the first time it is asked its
 * version.
 */
export const checkEnvironment = (path: string): Record<string, string> => ({
  PATH: path,
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  COREPACK_ENABLE_NETWORK: "0",
  COREPACK_ENABLE_AUTO_PIN: "0",
  NO_UPDATE_NOTIFIER: "1",
  npm_config_update_notifier: "false",
});

const runnable = (path: string, platform: NodeJS.Platform): boolean => {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The file a bare program name runs, looked up on `path` the way a shell would: the first folder that has it
 * (executable), and on Windows with each of `PATHEXT`'s extensions unless the name has one. Null when none has it.
 */
export function resolveProgram(
  program: string,
  path: string,
  platform: NodeJS.Platform,
  pathExt = ".COM;.EXE;.BAT;.CMD",
): string | null {
  const windows = platform === "win32";
  const folders = path.split(windows ? ";" : platform === process.platform ? hostDelimiter : ":").filter(Boolean);
  const exts = windows && !extname(program) ? pathExt.split(";").filter(Boolean) : [""];
  for (const folder of folders) {
    for (const ext of exts) {
      const candidate = join(folder, program + ext);
      if (runnable(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * How a resolved program is started without a shell. A Windows `.cmd` or `.bat` (npm's and corepack's shims, like
 * `pnpm.cmd`) only runs through cmd.exe; a check's arguments can't hold anything cmd reads as syntax (CHECK_ARG), so
 * passing them through it runs them as given.
 */
export function checkInvocation(
  file: string,
  args: readonly string[],
  host: Pick<CheckHost, "platform" | "comSpec">,
): { exe: string; args: string[] } {
  if (host.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    return { exe: host.comSpec ?? "cmd.exe", args: ["/d", "/c", file, ...args] };
  }
  return { exe: file, args: [...args] };
}

/**
 * Runs each check in `cwd`, one after another, each with its own timeout, and says what each showed: the one way a
 * checklist runs on a machine, in the project's checkout (`project.checks`) or a worktree of a merged branch
 * (`pr.base-merge-check`). Nothing here installs or fixes anything.
 */
export async function runProjectChecks(
  host: CheckHost,
  checks: readonly CheckToRun[],
  { cwd, exec, signal }: Pick<OperationContext<unknown>, "cwd" | "exec" | "signal">,
): Promise<ObservedCheck[]> {
  const path = await host.loginPath();
  const env = checkEnvironment(path);
  const results: ObservedCheck[] = [];
  for (const check of checks) {
    signal.throwIfAborted();
    const file = resolveProgram(check.program, path, host.platform, host.pathExt);
    if (!file) {
      results.push({ id: check.id, found: false, exitCode: null, timedOut: false, stdout: "", output: "" });
      continue;
    }
    const invocation = checkInvocation(file, check.args, host);
    const got = await exec(invocation.exe, invocation.args, {
      cwd,
      env,
      timeoutMs: host.checkTimeoutMs ?? PROJECT_CHECK_TIMEOUT_MS,
    }).catch((error: unknown) => {
      if (signal.aborted) throw error;
      // It was there and wouldn't start (a broken shim): it ran and failed, as far as the user can tell.
      return { exitCode: 127, output: String(error), stdout: "", stdoutTruncated: false, timedOut: false };
    });
    results.push({
      id: check.id,
      found: true,
      exitCode: got.timedOut ? null : got.exitCode,
      timedOut: got.timedOut,
      stdout: got.stdout.slice(0, PROJECT_CHECK_STDOUT_MAX),
      output: got.output.slice(-500),
    });
  }
  return results;
}

/**
 * `project.checks`: each of a project's accepted checks in its checkout here. What each showed goes back to the board,
 * which judges it, with the checkout's stack.
 */
export function projectChecksOperation(host: CheckHost): MachineOperation<typeof PROJECT_CHECKS_OPERATION.args> {
  return defineOperation({
    spec: PROJECT_CHECKS_OPERATION,
    async run({ args, cwd, exec, signal }): Promise<ProjectChecksResult> {
      // What the checklist's agent would read now: Cortex tells by it when the checklist may be out of date.
      const fingerprint = stackFingerprint(cwd);
      const results = await runProjectChecks(host, args.checks, { cwd, exec, signal });
      return { results, fingerprint };
    },
  });
}
