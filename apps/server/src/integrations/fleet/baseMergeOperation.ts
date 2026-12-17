import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  BRAND,
  PR_BASE_MERGE_CHECK_OPERATION,
  VERIFY_TAIL_MAX,
  type BaseMergeCheckResult,
  type ObservedCheck,
  type VerifyRun,
  verifyFilePath,
} from "@repo/contracts";
import type { RunGit } from "../backup.ts";
import { classifyHeadMove, fetchForHeadMove } from "../../sail/headMove.ts";
import { gateFetches, type RepoGate } from "../../sail/repoGate.ts";
import { messageOf, type Logger } from "../util.ts";
import { readRepoVerifyFile } from "./checklistOperation.ts";
import {
  checkInvocation,
  defineOperation,
  operationExec,
  resolveProgram,
  runProjectChecks,
  type CheckHost,
  type MachineOperation,
  type OperationContext,
} from "./operations.ts";

// `pr.baseMergeCheck` on the machine (docs/features/sail.md#review-prs): Review PRs on Cortex asks how a PR's head
// moved since its last verdict, and on a clean merge of the base branch, whether the merged head still passes the
// project's checklist and the repository's own verify step. Both run in a worktree of the merged head made for the
// check, never in the checkout, which may be on any branch with work in it, and the worktree goes when the check ends,
// however it ends. The verify step's command comes from the file committed at the merged head: Cortex never sends one.
// It counts only while the PR leaves the file as the base branch has it (ADR 0047): a PR that adds, removes or changes
// it would be vouching for itself, so the check says so and runs nothing.

/** Characters cmd.exe reads as syntax: a `.cmd` shim runs through it, so an argument with one can't go as given. */
const CMD_SYNTAX = /[&|<>^%!"()\r\n]/;

type Exec = OperationContext<unknown>["exec"];

/** git through the operation's own exec: killed with the job, its output capped and redacted. */
const gitOf =
  (exec: Exec): RunGit =>
  async (args, cwd, env) => {
    const got = await exec("git", args, { cwd, env: { GIT_TERMINAL_PROMPT: "0", ...env } });
    return { code: got.exitCode ?? 1, stdout: got.stdout, stderr: got.output };
  };

/** The verify step as committed in `tree`, run there with no shell: declared or not, and how it went. */
export async function runVerifyStep(
  host: CheckHost,
  tree: string,
  { exec, signal }: Pick<OperationContext<unknown>, "exec" | "signal">,
): Promise<VerifyRun> {
  const found = readRepoVerifyFile(tree);
  if (!found) return { declared: false };
  const failed = (command: string[] | null, tail: string): VerifyRun => ({
    declared: true,
    command,
    ok: false,
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    tail: tail.slice(-VERIFY_TAIL_MAX),
  });
  // An invalid file is a failed verify step, never "none declared": it says the repo meant to have one.
  if (!found.step) return failed(null, found.error ?? `${found.path} isn't a verify step`);
  const { command, timeoutMinutes } = found.step;
  const [program, ...args] = command as [string, ...string[]];
  const path = await host.loginPath();
  // A name is found on the login shell's PATH, as a check's is; a path is the repository's own script.
  const local = isAbsolute(program) || /[\\/]/.test(program);
  const file = local ? resolve(tree, program) : resolveProgram(program, path, host.platform, host.pathExt);
  if (!file || (local && !isFile(file))) {
    return failed(
      command,
      `${program} ${local ? "isn't in the repository" : "isn't on the PATH of a login shell here"}`,
    );
  }
  const invocation = checkInvocation(file, args, host);
  if (invocation.exe !== file && args.some((arg) => CMD_SYNTAX.test(arg))) {
    return failed(command, `${program} runs through cmd.exe here, which would read its arguments as commands`);
  }
  const started = Date.now();
  const got = await exec(invocation.exe, invocation.args, {
    cwd: tree,
    // CI, as tools that ask questions or watch for changes take it: nobody is there to answer.
    env: { PATH: path, CI: "1" },
    timeoutMs: timeoutMinutes * 60_000,
  }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return { exitCode: null, output: String(error), stdout: "", stdoutTruncated: false, timedOut: false };
  });
  return {
    declared: true,
    command,
    ok: !got.timedOut && got.exitCode === 0,
    exitCode: got.timedOut ? null : got.exitCode,
    timedOut: got.timedOut,
    durationMs: Date.now() - started,
    tail: got.output.slice(-VERIFY_TAIL_MAX),
  };
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export function baseMergeCheckOperation(deps: {
  checks: CheckHost;
  /** Where the merged head's worktree is made; the system's temp folder by default. */
  tempDir?: () => string;
  /** The machine's per-repository fetch gate, so this fetch can't race a run's worktree fetch in the same checkout. */
  gate?: RepoGate;
  /** Where a worktree that couldn't be removed is reported; the console by default. */
  log?: Logger;
  /** Removes the check's folder; fs.rmSync but in tests. */
  remove?: typeof rmSync;
}): MachineOperation<typeof PR_BASE_MERGE_CHECK_OPERATION.args> {
  return defineOperation({
    spec: PR_BASE_MERGE_CHECK_OPERATION,
    async run({ args, cwd, exec, signal, update }): Promise<BaseMergeCheckResult> {
      const git = deps.gate ? gateFetches(gitOf(exec), deps.gate) : gitOf(exec);
      const input = { fromOid: args.before, toOid: args.after, baseRef: args.base, headRef: args.pr.headRef };
      await fetchForHeadMove(git, cwd, input);
      const headMove = await classifyHeadMove(git, cwd, input);
      if (headMove.kind !== "base_merge_clean") return { headMove, verifyChanged: false, checks: null, verify: null };
      // The file as committed, by blob id: null where there is none.
      const verifyBlob = async (commit: string) => {
        const got = await git(["rev-parse", "--verify", "--quiet", `${commit}:${verifyFilePath()}`], cwd);
        return got.code === 0 ? got.stdout.trim() : null;
      };
      const [onBase, atHead] = await Promise.all([
        verifyBlob(`refs/remotes/origin/${args.base}`),
        verifyBlob(args.after),
      ]);
      if (onBase !== atHead) return { headMove, verifyChanged: true, checks: null, verify: null };

      update({ progress: "Checking out the merged head" });
      const scratch = mkdtempSync(join(deps.tempDir?.() ?? tmpdir(), `${BRAND.id}-merge-check-`));
      const tree = join(scratch, "tree");
      try {
        const added = await git(["worktree", "add", "--detach", "--quiet", tree, args.after], cwd);
        if (added.code !== 0) {
          throw new Error(`git couldn't check out ${args.after.slice(0, 7)}: ${added.stderr.trim()}`);
        }
        let checks: ObservedCheck[] | null = null;
        if (args.checks.length > 0) {
          update({ progress: "Running the checklist" });
          checks = await runProjectChecks(deps.checks, args.checks, { cwd: tree, exec, signal });
        }
        update({ progress: "Running the verify step" });
        const verify = await runVerifyStep(deps.checks, tree, { exec, signal });
        return { headMove, verifyChanged: false, checks, verify };
      } finally {
        // Also once the job was cancelled or timed out, so not through its exec, which is stopped by then. A folder that
        // won't go (a daemon the step started still holds files in it, on Windows) is logged: it mustn't turn a
        // finished check into an error, or skip the prune.
        try {
          (deps.remove ?? rmSync)(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch (error) {
          (deps.log ?? console).warn(
            `[sail] couldn't remove the merge check's worktree ${scratch}: ${messageOf(error)}`,
          );
        }
        const prune = operationExec(cwd, new AbortController().signal, Date.now() + 30_000);
        await prune("git", ["worktree", "prune"]).catch(() => null);
      }
    },
  });
}
