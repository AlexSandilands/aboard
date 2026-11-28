import type { MachineOperationSpec } from "@repo/contracts";
import type { z } from "zod";
import { captureProcess } from "../captureProcess.ts";
import { redact } from "../claudeTranscript.ts";
import { childEnvironment } from "../childEnv.ts";
import type { JobUpdate } from "./jobs.ts";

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
   * server's without the board's own variables and inherited git config; its output is capped and has secrets taken
   * out.
   */
  exec: (
    exe: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string>; stdin?: string },
  ) => Promise<OperationExec>;
}

export interface MachineOperation<Args extends z.ZodType = z.ZodType> {
  spec: MachineOperationSpec<Args>;
  /** What it does. What it returns is the job's result, and must be JSON. */
  run(ctx: OperationContext<z.infer<Args>>): Promise<unknown>;
}

export const defineOperation = <Args extends z.ZodType>(operation: MachineOperation<Args>): MachineOperation<Args> =>
  operation;

/** The operations this version does. Empty until a feature needs one (#202's clone, #203's fixes, #228's checks). */
export const MACHINE_OPERATIONS: readonly MachineOperation[] = [];

/** Runs a program for an operation, killed when `signal` aborts or at `deadline`. */
export function operationExec(cwd: string, signal: AbortSignal, deadline: number): OperationContext<unknown>["exec"] {
  return async (exe, args, opts = {}) => {
    signal.throwIfAborted();
    const got = await captureProcess({
      exe,
      args,
      cwd: opts.cwd ?? cwd,
      env: childEnvironment(opts.env ?? {}),
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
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
