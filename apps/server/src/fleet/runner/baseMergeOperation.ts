import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import {
  BRAND,
  PR_BASE_MERGE_CHECK_OPERATION,
  readVerifyFile,
  VERIFY_TAIL_MAX,
  type BaseMergeCheckResult,
  type FoundVerifyFile,
  type ObservedCheck,
  type VerifyRun,
  verifyFilePath,
} from "@repo/contracts";
import { defaultRunGit, stoppableGit, type RunGit } from "../../integrations/backup/backup.ts";
import { classifyHeadMove, fetchForHeadMove } from "../../sail/headMove.ts";
import { gateFetches, retryLockedFetches, type RepoGate } from "../../sail/repoGate.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import { VERIFY_FILE_MAX_BYTES } from "./checklistOperation.ts";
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

// `pr.base-merge-check` on the machine (docs/guide/sail.md#review-prs): Review PRs on Cortex asks how a PR's head
// moved since its last verdict, and on a clean merge of the base branch, whether the merged head still passes the
// project's checklist and the repository's own verify step. Both run in a worktree of the merged head made for the
// check, never in the checkout, which may be on any branch with work in it, and the worktree goes when the check ends,
// however it ends. The verify step's command comes from the file committed at the merged head, read from git rather
// than the worktree's disk: Cortex never sends one. The step counts only while the PR leaves it as the base branch
// has it (ADR 0047): a PR that adds, removes or changes the file, or touches a file its command names, would be
// vouching for itself, so the check says so and runs nothing. Paths are compared ignoring case, as a Mac's or Windows' disk
// reads them: there `.ABOARD/verify.json` is the verify file too.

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

/** An entry of a commit's tree, as `git ls-tree -l` lists it. */
export interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  /** In bytes; null for a folder or a submodule. */
  size: number | null;
  /** From the repository's root, as git spells it. */
  path: string;
}

const LS_TREE_RECORD = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t([\s\S]+)$/;

/** One level of a tree: `treeish` is a commit's `<commit>^{tree}` or a folder's object id, `prefix` the folder's path. */
async function listTree(git: RunGit, cwd: string, treeish: string, prefix: string) {
  const got = await git(["ls-tree", "-l", "-z", treeish], cwd);
  if (got.code !== 0) throw new Error(`git couldn't list ${treeish.slice(0, 12)}: ${got.stderr.trim()}`);
  return got.stdout
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const m = LS_TREE_RECORD.exec(record);
      if (!m) throw new Error(`git ls-tree listed what isn't an entry: ${JSON.stringify(record.slice(0, 100))}`);
      const name = m[5]!;
      const entry: TreeEntry = {
        mode: m[1]!,
        type: m[2]!,
        oid: m[3]!,
        size: m[4] === "-" ? null : Number(m[4]),
        path: prefix + name,
      };
      return { name, entry };
    });
}

/**
 * Every entry of `commit` at `path` ignoring case, folders included, walked a level at a time: what a case-insensitive
 * disk (a Mac's, Windows') may read at `path`, where git can hold `.aboard/verify.json` and `.ABOARD/verify.json` as
 * two files. A part of the path that isn't a folder (a link, say) is an entry too, at its own shorter path: the disk
 * would read through it.
 */
export async function entriesIgnoringCase(
  git: RunGit,
  cwd: string,
  commit: string,
  path: string,
): Promise<TreeEntry[]> {
  const parts = path.split("/");
  let folders = [{ treeish: `${commit}^{tree}`, prefix: "" }];
  const found: TreeEntry[] = [];
  for (const [i, part] of parts.entries()) {
    const next: typeof folders = [];
    for (const folder of folders) {
      for (const { name, entry } of await listTree(git, cwd, folder.treeish, folder.prefix)) {
        if (name.toLowerCase() !== part.toLowerCase()) continue;
        if (i < parts.length - 1 && entry.type === "tree") next.push({ treeish: entry.oid, prefix: `${entry.path}/` });
        else found.push(entry);
      }
    }
    folders = next;
  }
  return found;
}

/** The verify file as `entry` holds it, read from git: its step or why it isn't one; null when it is no file. */
async function readVerifyEntry(
  git: RunGit,
  cwd: string,
  entry: TreeEntry | undefined,
): Promise<FoundVerifyFile | null> {
  if (!entry) return null;
  const { path } = entry;
  // Never through a link: what a link points at isn't what git compared.
  if (entry.mode === "120000") return { path, step: null, error: `${path} is a symbolic link; commit the file itself` };
  if (entry.type !== "blob" || path.toLowerCase() !== verifyFilePath().toLowerCase()) return null;
  if ((entry.size ?? 0) > VERIFY_FILE_MAX_BYTES) {
    return { path, step: null, error: `${path} is over ${VERIFY_FILE_MAX_BYTES / 1000} KB` };
  }
  const got = await git(["cat-file", "blob", entry.oid], cwd);
  if (got.code !== 0) return { path, step: null, error: `${path} couldn't be read from git` };
  const read = readVerifyFile(got.stdout);
  return read.ok ? { path, step: read.step, error: null } : { path, step: null, error: read.error };
}

/**
 * The paths from the repository's root that a verify command names directly: the program and each argument read as a
 * relative path. Some are no file at all (`-e`, `check`); they are only compared with the files a PR changes.
 */
export function namedRepoPaths(command: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const arg of command) {
    if (posix.isAbsolute(arg) || win32.isAbsolute(arg)) continue;
    const path = posix.normalize(arg.replaceAll("\\", "/")).replace(/\/+$/, "");
    if (path === "" || path === "." || path === ".." || path.startsWith("../")) continue;
    paths.add(path);
  }
  return [...paths];
}

/** The first file of `changed` that `named` names, ignoring case, as git spells it; null when there is none. */
export function changedNamedFile(named: readonly string[], changed: readonly string[]): string | null {
  const byKey = new Map(changed.map((path) => [path.toLowerCase(), path]));
  for (const path of named) {
    const hit = byKey.get(path.toLowerCase());
    if (hit !== undefined) return hit;
  }
  return null;
}

/** How the verify file differs between the base branch and the merged head; null when the PR leaves it alone. */
export function verifyFileChange(onBase: readonly TreeEntry[], atHead: readonly TreeEntry[]): string | null {
  const key = (entry: TreeEntry) => `${entry.mode} ${entry.oid} ${entry.path}`;
  const baseKeys = new Set(onBase.map(key));
  const headKeys = new Set(atHead.map(key));
  const added = atHead.find((entry) => !baseKeys.has(key(entry)));
  const removed = onBase.find((entry) => !headKeys.has(key(entry)));
  // Two spellings at the head: which one a case-insensitive disk checks out is up to the order git writes them in.
  if (atHead.length > 1) return (added ?? atHead[0]!).path;
  return added?.path ?? removed?.path ?? null;
}

/** The verify step `found` at the merged head, run in `tree` with no shell: declared or not, and how it went. */
export async function runVerifyStep(
  host: CheckHost,
  tree: string,
  found: FoundVerifyFile | null,
  { exec, signal }: Pick<OperationContext<unknown>, "exec" | "signal">,
): Promise<VerifyRun> {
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
      const fetching = retryLockedFetches(gitOf(exec));
      const git = deps.gate ? gateFetches(fetching, deps.gate) : fetching;
      const input = { fromOid: args.before, toOid: args.after, baseRef: args.base, headRef: args.pr.headRef };
      await fetchForHeadMove(git, cwd, input);
      const headMove = await classifyHeadMove(git, cwd, input);
      const none = { verifyChanged: false, verifyChangedFile: null, checks: null, verify: null };
      if (headMove.kind !== "base_merge_clean") return { headMove, ...none };
      // Trees, the verify file and the PR's changed files are read with the machine's git, not the operation's exec,
      // whose output is redacted and capped: a command line or a path must reach the check as git has it.
      const read = stoppableGit(defaultRunGit, signal);
      const changed = (file: string) => ({ ...none, headMove, verifyChanged: true, verifyChangedFile: file });
      const baseRef = `refs/remotes/origin/${args.base}`;
      const [onBase, atHead] = await Promise.all(
        [baseRef, args.after].map((commit) => entriesIgnoringCase(read, cwd, commit, verifyFilePath())),
      );
      const fileChange = verifyFileChange(onBase!, atHead!);
      if (fileChange !== null) return changed(fileChange);
      const found = await readVerifyEntry(read, cwd, atHead![0]);
      if (found?.step) {
        // The PR's own changes, as its reviewed head had them against the base: what its last verdict was about. A file
        // the command names that they touch (the script it runs) would have the PR vouch for itself.
        const diff = await read(
          ["diff", "--name-only", "--no-renames", "-z", `${baseRef}...${args.before}`, "--"],
          cwd,
        );
        if (diff.code !== 0) throw new Error(`git couldn't list the PR's changes: ${diff.stderr.trim()}`);
        const touched = changedNamedFile(
          namedRepoPaths(found.step.command),
          diff.stdout.split("\0").filter((path) => path !== ""),
        );
        if (touched !== null) return changed(touched);
      }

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
        const verify = await runVerifyStep(deps.checks, tree, found, { exec, signal });
        return { headMove, verifyChanged: false, verifyChangedFile: null, checks, verify };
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
