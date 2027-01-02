import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { GaveUp } from "@repo/contracts";
import { canonicalPath, pushToOf, tipInMerged } from "../../sail/worktrees.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { messageOf } from "../../integrations/util.ts";

// What a machine that lost a task still has of it (docs/features/fleet.md#the-old-machine-gives-up): each worktree's
// uncommitted work is committed and pushed to the branch that work was on, and to no other. Never by force: a branch
// that moved on meanwhile is left as it is, and the work stays in its worktree, named in the Logbook.

const PUSH_TRIES = 3;
const PUSH_RETRY_MS = 5_000;
/** Commits named in the Logbook; the rest are counted. */
export const COMMITS_SHOWN = 20;
/** A new file past this isn't work an agent wrote: a build, a download. It stays where it is. */
const MAX_NEW_FILE_BYTES = 5 * 1024 * 1024;

/** New files that often hold a secret, which nobody looked at before the push. */
const SECRET_FILES = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.(npmrc|netrc|pypirc)$/i,
  /credentials?(\.json)?$/i,
  /secrets?\.(json|ya?ml|toml|env)$/i,
];
const EXAMPLE_FILE = /\.(example|sample|template)$/i;
export const looksSecret = (path: string): boolean => {
  const name = basename(path);
  return !EXAMPLE_FILE.test(name) && SECRET_FILES.some((pattern) => pattern.test(name));
};

export type Leftovers = Pick<GaveUp, "pushed" | "kept" | "branches">;

/** Whether a new file is left out of the commit: it may hold a secret, or is too large, or can't be read. */
const mustStay = (worktree: string, file: string): boolean => {
  if (looksSecret(file)) return true;
  try {
    return statSync(join(worktree, file)).size > MAX_NEW_FILE_BYTES;
  } catch {
    return true;
  }
};

/** Files a few hundred at a time, for a command line. */
const batches = (files: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(files.length / 200) }, (_, i) => files.slice(i * 200, (i + 1) * 200));

export async function pushLeftovers(input: {
  runGit: RunGit;
  /** The task's worktrees on this machine: what is uncommitted there is committed. */
  worktrees: readonly string[];
  /** The project's checkout. Only its own worktrees are touched. */
  root: string;
  /**
   * The task's branches, the one to go on from first: those no worktree has are pushed from the checkout, and only these
   * may be pushed to by tracking.
   */
  branches: readonly string[];
  /** Branches nothing is pushed to: the default branch, an epic's integration branch. */
  never: readonly string[];
  /** What the task's merged PRs ended at: work that is in one isn't left over. */
  mergedHeads: readonly string[];
  commitMessage: string;
  /**
   * Whether a worktree is another run's now (one sent since, kept while this went on): asked right before its work is
   * committed and again before the commit, with nothing awaited in between, so it is left as it is, and so is its branch.
   */
  taken?: (path: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Leftovers> {
  const { runGit } = input;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => void setTimeout(done, ms).unref()));
  const out: Leftovers = { pushed: [], kept: [], branches: [] };
  const known = new Set(input.branches);
  /** Where each local branch's work goes; null when it is all in a merged pull request. */
  const targets = new Map<string, string | null>();
  const git = (args: string[], cwd: string) =>
    runGit(args, cwd).catch((error: unknown) => ({ code: 1, stdout: "", stderr: messageOf(error) }));
  const said = (result: { stdout: string; stderr: string }): string =>
    (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ").slice(0, 300) || "git failed";
  /** Branches already seen to, so a branch in a worktree isn't pushed again from the checkout. */
  const done = new Set<string>();

  /** Commits what is uncommitted in a worktree; says what had to stay. False when it was another run's by then. */
  const commit = async (path: string, branch: string): Promise<boolean> => {
    const keep = (detail: string) => out.kept.push({ path, branch, why: "uncommitted", detail });
    const status = await git(["status", "--porcelain"], path);
    if (status.code !== 0) {
      keep(said(status));
      return true;
    }
    if (!status.stdout.trim()) return true;
    const conflicted = await git(["ls-files", "--unmerged"], path);
    const merging = await git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], path);
    if (conflicted.stdout.trim() || merging.code === 0) {
      keep("it was in the middle of a merge");
      return true;
    }
    const listed = await git(["ls-files", "--others", "--exclude-standard", "-z"], path);
    const fresh = listed.stdout.split("\0").filter(Boolean);
    const stays = fresh.filter((file) => mustStay(path, file));
    const take = fresh.filter((file) => !stays.includes(file));
    const before = await git(["write-tree"], path);
    const ran = [await git(["add", "--update"], path)];
    for (const files of batches(take)) ran.push(await git(["--literal-pathspecs", "add", "--", ...files], path));
    // The same for new files the agent had staged itself when it was stopped.
    const staged = await git(["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "-z"], path);
    const unwanted = staged.stdout.split("\0").filter((file) => file && mustStay(path, file));
    for (const files of batches(unwanted)) {
      ran.push(await git(["--literal-pathspecs", "reset", "--quiet", "--", ...files], path));
    }
    stays.push(...unwanted);
    const failed = [staged, ...ran].find((result) => result.code !== 0);
    const nothing = !failed && (await git(["diff", "--cached", "--quiet"], path)).code === 0;
    if (input.taken?.(path)) {
      // Another run's since it was staged: put back as it was found, and left to that run.
      if (before.code === 0) await git(["read-tree", before.stdout.trim()], path);
      return false;
    }
    // Past the project's hooks: they check finished work, and nobody is there to fix what they refuse.
    const made =
      failed || nothing
        ? null
        : await git(
            ["-c", "commit.gpgsign=false", "commit", "--no-verify", "--quiet", "-m", input.commitMessage],
            path,
          );
    if (failed || (made && made.code !== 0)) {
      // As it was found: what was staged before stays staged.
      if (before.code === 0) await git(["read-tree", before.stdout.trim()], path);
      keep(`it couldn't be committed: ${said(failed ?? made!)}`);
      return true;
    }
    if (stays.length > 0) {
      const named = stays.slice(0, 5).join(", ") + (stays.length > 5 ? ` and ${stays.length - 5} more` : "");
      keep(`may hold a secret, or too large: ${named}`);
    }
    return true;
  };

  /** Pushes what `ref` has past its branch on origin. */
  const push = async (cwd: string, ref: string, branch: string): Promise<void> => {
    const keep = (why: "diverged" | "failed", detail: string) => out.kept.push({ path: cwd, branch, why, detail });
    const tip = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    if (tip.code !== 0) return;
    const sha = tip.stdout.trim();
    if (await tipInMerged(runGit, cwd, sha, input.mergedHeads)) return void targets.set(branch, null);
    // A branch that tracks a base (an epic's, another task's) was started from it: its work goes to its own name.
    const meant = await pushToOf(runGit, cwd, branch, known);
    const target = input.never.includes(meant) ? branch : meant;
    targets.set(branch, input.never.includes(target) ? null : target);
    const own = await git(["rev-list", "--count", sha, "--not", "--remotes=origin"], cwd);
    if (own.code === 0 && own.stdout.trim() === "0") return;
    if (input.never.includes(target)) {
      return void keep("failed", `its commits are for ${target}, which nothing is pushed to by itself`);
    }
    for (let attempt = 1; ; attempt++) {
      const there = await git(["ls-remote", "origin", `refs/heads/${target}`], cwd);
      const head = there.code === 0 ? (there.stdout.trim().split(/\s+/)[0] ?? "") : "";
      // Its commits have to be here to tell whether this one goes on from them.
      const read = head ? await git(["fetch", "--quiet", "origin", `refs/heads/${target}`], cwd) : there;
      if (read.code === 0) {
        if (head) {
          if ((await git(["merge-base", "--is-ancestor", sha, head], cwd)).code === 0) return;
          if ((await git(["merge-base", "--is-ancestor", head, sha], cwd)).code !== 0) {
            return void keep(
              "diverged",
              `origin's ${target} has commits this machine's doesn't, so nothing was pushed over them`,
            );
          }
        }
        const not = head ? [head] : ["--remotes=origin"];
        const count = await git(["rev-list", "--count", sha, "--not", ...not], cwd);
        const subjects = await git(["log", `-${COMMITS_SHOWN}`, "--format=%H%x09%s", sha, "--not", ...not], cwd);
        // Plain: origin refuses it when the branch moved on since it was read.
        const pushed = await git(["push", "--no-verify", "origin", `${sha}:refs/heads/${target}`], cwd);
        if (pushed.code === 0) {
          const commits = subjects.stdout
            .split("\n")
            .filter(Boolean)
            .map((line) => ({ sha: line.slice(0, line.indexOf("\t")), subject: line.slice(line.indexOf("\t") + 1) }));
          out.pushed.push({
            branch: target,
            commits,
            count: Number(count.stdout.trim()) || Math.max(commits.length, 1),
          });
          return;
        }
        if (attempt >= PUSH_TRIES) return void keep("failed", said(pushed));
      } else if (attempt >= PUSH_TRIES) return void keep("failed", said(read));
      await sleep(PUSH_RETRY_MS);
    }
  };

  /** The repository a folder is in, by its git folder, which a checkout shares with its worktrees. */
  const repositoryAt = async (cwd: string): Promise<string | null> => {
    const common = await git(["rev-parse", "--git-common-dir"], cwd);
    return common.code === 0 ? canonicalPath(resolve(cwd, common.stdout.trim())) : null;
  };
  const project = await repositoryAt(input.root);
  const seen = new Set<string>();

  for (const given of input.worktrees) {
    if (!existsSync(given)) continue;
    // A session may have been started in a folder of its worktree; the work is all of it.
    const top = await git(["rev-parse", "--show-toplevel"], given);
    // Not a worktree git can read: there is nothing of it to tell.
    if (top.code !== 0) continue;
    const real = canonicalPath(top.stdout.trim());
    const path = real === canonicalPath(given) ? given : resolve(top.stdout.trim());
    if (seen.has(real)) continue;
    seen.add(real);
    // Another repository, or the checkout itself, is the user's.
    if (real === canonicalPath(input.root) || (await repositoryAt(path)) !== project) {
      const dirty = (await git(["status", "--porcelain"], path)).stdout.trim() !== "";
      if (dirty)
        out.kept.push({ path, branch: null, why: "uncommitted", detail: "it isn't a worktree of the project" });
      continue;
    }
    const head = await git(["rev-parse", "--abbrev-ref", "HEAD"], path);
    if (head.code !== 0) continue;
    const branch = head.stdout.trim();
    if (branch === "HEAD") {
      const dirty = (await git(["status", "--porcelain"], path)).stdout.trim() !== "";
      const own = await git(["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], path);
      if (dirty || own.stdout.trim() !== "0") {
        out.kept.push({
          path,
          branch: null,
          why: "failed",
          detail: "it is on no branch (a rebase, or a commit checked out)",
        });
      }
      continue;
    }
    done.add(branch);
    if (input.taken?.(path) || !(await commit(path, branch))) continue;
    // Taken while its status was read (a clean one has nothing to commit): not pushed either.
    if (input.taken?.(path)) continue;
    await push(path, "HEAD", branch);
  }
  for (const branch of input.branches) {
    if (done.has(branch) || branch.startsWith("-")) continue;
    await push(input.root, `refs/heads/${branch}`, branch);
  }
  // By the task's own order, not by what was pushed: a file left lying in an older worktree says nothing of where the
  // work is. A branch no link names (a run's) comes after.
  const ordered = [...input.branches.filter((name) => !name.startsWith("-")), ...targets.keys()];
  out.branches = [
    ...new Set(
      ordered.flatMap((name) => {
        const target = targets.has(name) ? targets.get(name)! : name;
        return target === null || input.never.includes(target) ? [] : [target];
      }),
    ),
  ];
  return out;
}
