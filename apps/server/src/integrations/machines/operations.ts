import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLONE_PROJECT_OPERATION, type MachineOperationSpec } from "@repo/contracts";
import type { z } from "zod";
import { captureProcess } from "../captureProcess.ts";
import { redact } from "../claudeTranscript.ts";
import { childEnvironment } from "../childEnv.ts";
import { AppError } from "../../errors.ts";
import { remoteIdentity } from "./checkouts.ts";
import type { JobUpdate } from "./jobs.ts";
import { checkCloneTarget, shortenHome, type FolderRules } from "./projectFolders.ts";

// The operations a runner does for its board without a task (docs/features/remote-machines.md#jobs-without-a-task):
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
    },
  ) => Promise<OperationExec>;
}

export interface MachineOperation<Args extends z.ZodType = z.ZodType> {
  spec: MachineOperationSpec<Args>;
  /** What it does. What it returns is the job's result, and must be JSON. */
  run(ctx: OperationContext<z.infer<Args>>): Promise<unknown>;
}

export const defineOperation = <Args extends z.ZodType>(operation: MachineOperation<Args>): MachineOperation<Args> =>
  operation;

/**
 * The operations this version does, given what they need of the runner, but for the fixes (`fixOperations`, which
 * build on these types) that `createIntegrations` adds. #228's checks join them.
 */
export function machineOperations(deps: { folders: FolderRules }): readonly MachineOperation[] {
  return [cloneProjectOperation(deps.folders)];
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
export function operationExec(cwd: string, signal: AbortSignal, deadline: number): OperationContext<unknown>["exec"] {
  return async (exe, args, opts = {}) => {
    signal.throwIfAborted();
    const got = await captureProcess({
      exe,
      args,
      cwd: opts.cwd ?? cwd,
      env: opts.cleanEnv ? (opts.env ?? {}) : childEnvironment(opts.env ?? {}),
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
      ...(opts.onOutput ? { onOutput: opts.onOutput } : {}),
      timeoutMs: Math.max(1, deadline - Date.now()),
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
    };
  };
}
