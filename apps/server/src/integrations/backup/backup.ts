import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupManifest, BRAND, githubRepositoryOf, type BackupCommit, type BackupHistory } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { DUMP_ENTRIES } from "../../services/backup/files.ts";
import { isBackupRepo, isFlatDump, machineFolders, writeRepoIndex } from "../../services/backup/repo.ts";
import { childEnvironment } from "../childEnv.ts";
import { endChild } from "../processTree.ts";
import type { Logger } from "../util.ts";

// Running git, and the clone of the backup repository: getting it, bringing it up to date, committing and pushing it, and
// reading a commit of it. What goes into it is cortexBackup/.

const GIT_TIMEOUT_MS = 2 * 60_000;
/** Files a host adds to a new repo (GitHub's "Add a README"), which don't make it someone else's repo. */
export const REPO_BOILERPLATE = /^(readme|license|licence)(\.[\w.]+)?$|^\.git(ignore|attributes)$/i;
/** How many of a board's backups the restore window gets at a time. */
const HISTORY_PAGE = 200;
/** A commit as the restore window sends it: a hash or HEAD, never something git would read as an option. */
const COMMIT_REF = /^(HEAD|[0-9a-f]{4,64})$/i;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
/**
 * `env` is set on top of the environment git otherwise gets. Once `signal` aborts git is killed, and the call fails with
 * the signal's reason when it has ended: until then it holds `cwd`, which Windows won't remove meanwhile.
 */
export type RunGit = (
  args: string[],
  cwd: string,
  env?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<GitResult>;

// GIT_TERMINAL_PROMPT=0 makes a missing credential fail instead of waiting for input nobody will type. A parent's git config by environment (a Sail push guard, when
// the board runs inside an agent's run) stays out of it, as it does for agents (childEnvironment).
export const defaultRunGit: RunGit = (args, cwd, env, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => endChild(child);
    // Not execFile's own `signal`: that answers as it kills git, before git has ended.
    const child = execFile(
      "git",
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
        env: childEnvironment({ GIT_TERMINAL_PROMPT: "0", ...env }),
      },
      (error, stdout, stderr) => {
        signal?.removeEventListener("abort", stop);
        if (!error) return resolve({ code: 0, stdout, stderr });
        if (signal?.aborted) return reject(signal.reason as Error);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new Error("git was not found on PATH", { cause: error }));
        }
        if (error.killed) return reject(new Error(`git ${args[0] ?? ""} timed out`));
        resolve({ code: typeof error.code === "number" ? error.code : 1, stdout, stderr });
      },
    );
    signal?.addEventListener("abort", stop, { once: true });
  });

/**
 * `runGit` for work that `signal` stops: it starts no more git once it has aborted, and a call that was going then
 * answers only when every other one has ended too, so work that ran several at once leaves none behind.
 */
export function stoppableGit(runGit: RunGit, signal: AbortSignal): RunGit {
  const going = new Set<Promise<GitResult>>();
  return async (args, cwd, env) => {
    signal.throwIfAborted();
    const run = runGit(args, cwd, env, signal);
    going.add(run);
    try {
      return await run;
    } finally {
      going.delete(run);
      if (signal.aborted) await Promise.allSettled(going);
    }
  };
}

/** "Back up: 2 tasks changed, 1 added" from `git status --porcelain` lines (task files sit in their board's folder). */
export function commitMessage(changes: readonly string[]): string {
  const counts = { added: 0, changed: 0, removed: 0 };
  for (const line of changes) {
    if (!/ ([^/ ]+\/)?tasks\//.test(line)) continue;
    const code = line.slice(0, 2);
    if (/[A?]/.test(code)) counts.added += 1;
    else if (/D/.test(code)) counts.removed += 1;
    else counts.changed += 1;
  }
  const parts = [
    counts.changed ? `${counts.changed} task${counts.changed === 1 ? "" : "s"} changed` : null,
    counts.added ? `${counts.added} added` : null,
    counts.removed ? `${counts.removed} removed` : null,
  ].filter(Boolean);
  return `Back up: ${parts.length ? parts.join(", ") : "settings and history"}`;
}

/** What a commit of ours that only moved a folder says, now and in earlier versions: it saved nothing. */
const MOVED_FOLDER = /^(Move the backup into|Rename the backup folder) /;

export type BackupClone = ReturnType<typeof createBackupClone>;

/** A folder a board's backup was in ("" for the repo's root), from the commit that put it there until one took it away. */
interface Place {
  place: string;
  since: string;
  /** Null while it is still there. */
  until: string | null;
}

/** The clone of the backup repository in `dir`, which the server keeps to itself. */
export function createBackupClone({ dir, runGit, log }: { dir: string; runGit: RunGit; log: Logger }) {
  const git = async (...args: string[]): Promise<string> => {
    const result = await runGit(args, dir);
    if (result.code !== 0) throw new Error(`git ${args[0]}: ${(result.stderr || result.stdout).trim()}`);
    return result.stdout;
  };
  const exists = () => existsSync(join(dir, ".git"));

  /**
   * Clears what a run that was killed with the server left, which would fail every run from then on: git's lock, a rebase
   * under way, and folders half written. Runs are one at a time, and each writes every board whole.
   */
  const tidy = async () => {
    const left = (name: string) => join(dir, ".git", name);
    rmSync(left("index.lock"), { force: true });
    if (existsSync(left("rebase-merge")) || existsSync(left("rebase-apply"))) await git("rebase", "--abort");
    await git("reset", "--hard", "--quiet");
    await git("clean", "-fdxq");
  };

  /** The repository on GitHub it is a clone of, as `owner/name`; null when that can't be told. */
  const repository = async (): Promise<string | null> => {
    const found = githubRepositoryOf((await runGit(["remote", "get-url", "origin"], dir)).stdout);
    return found && `${found.owner}/${found.repo}`;
  };

  /** Clones `remote`, or points the clone there is at it. Refuses a repository that holds something else. */
  const prepare = async (remote: string) => {
    mkdirSync(dir, { recursive: true });
    if (exists()) await tidy();
    else {
      // What a clone that was cut short left.
      for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
      await git("clone", "--", remote, ".");
    }
    // A repo created on GitHub with a README or licence is still an empty backup repo; anything else tracked
    // without a backup of ours (backup.json, a flat dump, or a board's folder) is someone else's repo.
    const tracked = (await git("ls-files")).split("\n").filter(Boolean);
    if (tracked.some((path) => !REPO_BOILERPLATE.test(path)) && !isBackupRepo(dir)) {
      throw new AppError("VALIDATION", "The repository holds something else: connect an empty one");
    }
    const current = await runGit(["remote", "get-url", "origin"], dir);
    if (current.stdout.trim() === remote) return;
    // Re-added rather than set-url, so the old remote's branches and our upstream go with it; the next pull
    // or push sets them up against the new remote.
    if (current.code === 0) await git("remote", "remove", "origin");
    await git("remote", "add", "--", "origin", remote);
  };

  // Use the machine's identity when it has one; a fresh machine gets the app's, rather than a failed commit.
  // The rebase in pull() needs it too: it rewrites our backup commits onto the remote's.
  const identity = async (): Promise<string[]> =>
    (await runGit(["config", "user.email"], dir)).code === 0
      ? []
      : ["-c", `user.name=${BRAND.name}`, "-c", `user.email=${BRAND.id}@localhost`];

  /**
   * Commits everything that changed but the folders `except`. Returns whether anything had. Forced, as a .gitignore in the
   * repository, or the computer's own, would leave out a board's folder or its images without a word.
   */
  const commitAll = async (
    message: string | ((changes: readonly string[]) => string),
    except: readonly string[] = [],
  ): Promise<boolean> => {
    await git("add", "--all", "--force", "--", ".", ...except.map((folder) => `:(top,literal,exclude)${folder}`));
    // Staged ones alone: a folder left out can still differ.
    const changes = (await git("status", "--porcelain", "--untracked-files=no"))
      .split("\n")
      .filter((line) => /^[^ ]/.test(line));
    if (changes.length === 0) return false;
    const text = typeof message === "string" ? message : message(changes);
    await git(...(await identity()), "commit", "--quiet", "-m", text);
    return true;
  };

  /** "origin/main", or null when the branch tracks nothing. */
  const upstreamOf = async (): Promise<string | null> => {
    const result = await runGit(["rev-parse", "--abbrev-ref", "@{u}"], dir);
    return result.code === 0 ? result.stdout.trim() : null;
  };

  /**
   * Tracks the remote's default branch when the clone tracks nothing: it was made while the repository was empty, and
   * somebody has pushed since. False when there is nothing to track.
   */
  const adoptRemoteBranch = async (): Promise<boolean> => {
    if ((await runGit(["remote", "set-head", "origin", "--auto"], dir)).code !== 0) return false;
    const head = await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir);
    if (head.code !== 0) return false;
    return (await runGit(["branch", `--set-upstream-to=${head.stdout.trim()}`], dir)).code === 0;
  };

  /**
   * Brings in commits the remote has and the clone doesn't (another server's backup, a README edited on GitHub), so the
   * push isn't rejected. Returns an error message instead of throwing: offline, the run still commits locally.
   *
   * Our own commits go on top. When they can't, as another server took a folder of the same name first, they are set aside
   * on a branch of the clone and it starts from the remote's again: the run writes every board whole anyway.
   *
   * Commits that were pushed and have since been taken off GitHub aren't ours to put back, which is what the fork point tells.
   */
  const pull = async (): Promise<string | null> => {
    const fetched = await runGit(["fetch", "--quiet", "origin"], dir);
    if (fetched.code !== 0) return `git fetch: ${(fetched.stderr || fetched.stdout).trim()}`;
    if (!(await upstreamOf()) && !(await adoptRemoteBranch())) return null;
    if ((await runGit([...(await identity()), "rebase", "--fork-point", "--quiet", "@{u}"], dir)).code === 0)
      return null;
    await runGit(["rebase", "--abort"], dir);
    const kept = `unpushed-backups-${(await git("rev-parse", "--short", "HEAD")).trim()}`;
    await git("branch", "--force", kept, "HEAD");
    await git("reset", "--hard", "--quiet", "@{u}");
    log.warn(`[backup] backups that couldn't be pushed are kept on the branch ${kept} in ${dir}`);
    return null;
  };

  /** Pushes when HEAD is ahead of its upstream (to that branch, whatever ours is called), or has none yet. */
  const push = async () => {
    if ((await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code !== 0) return;
    const upstream = await upstreamOf();
    if (upstream) {
      const ahead = await runGit(["rev-list", "--count", "@{u}..HEAD"], dir);
      if (ahead.code === 0 && ahead.stdout.trim() === "0") return;
      await git("push", "--quiet", "origin", `HEAD:${upstream.replace(/^origin\//, "")}`);
    } else {
      await git("push", "--quiet", "-u", "origin", "HEAD");
    }
  };

  /**
   * A flat backup (a dump at the repo's root, from before folders) moves into the folder `name` in a commit of its own, so
   * git follows each file's history across the move.
   */
  const moveFlat = async (name: () => string): Promise<void> => {
    if (!isFlatDump(dir)) return;
    const folder = name();
    mkdirSync(join(dir, folder));
    for (const entry of DUMP_ENTRIES) {
      if (existsSync(join(dir, entry))) renameSync(join(dir, entry), join(dir, folder, entry));
    }
    // Temp files a crash left at the root would otherwise be committed with the move.
    for (const leftover of readdirSync(dir).filter((n) => n.endsWith(".json.tmp"))) rmSync(join(dir, leftover));
    writeRepoIndex(dir);
    await commitAll(`Move the backup into ${folder}/`);
  };

  /**
   * Puts a folder back as it was last committed, after a board that failed halfway. Where that fails too, the next run
   * clears it (`tidy`): this one leaves it out of its commit either way.
   */
  const discard = async (folder: string): Promise<void> => {
    await runGit(["checkout", "--quiet", "HEAD", "--", folder], dir);
    await runGit(["clean", "-fdxq", "--", folder], dir);
  };

  /** Whose folder a commit has, by its manifest; null when that doesn't say, or there is none. */
  const ownerAt = async (commit: string, folder: string): Promise<string | null> => {
    const shown = await runGit(["show", `${commit}:${folder}/manifest.json`], dir);
    try {
      return shown.code === 0 ? (BackupManifest.parse(JSON.parse(shown.stdout)).instanceId ?? null) : null;
    } catch {
      return null;
    }
  };

  /**
   * Whether the last commit has a backup of the board `instanceId` in `folder`, whatever half of a run is on disk: another
   * server's board may have the name.
   */
  const hasCommitted = async (folder: string, instanceId: string): Promise<boolean> => {
    // On a case-insensitive disk the folder can be spelled another way in git than on disk.
    const names = (await git("ls-tree", "-d", "-z", "--name-only", "HEAD")).split("\0");
    const name = names.find((there) => there.toLowerCase() === folder.toLowerCase());
    return name !== undefined && (await ownerAt("HEAD", name)) === instanceId;
  };

  /** What the last commit has in each folder at the top, by the hash of all that is in it. None before the first commit. */
  const trees = async (): Promise<Map<string, string>> => {
    const listed = await runGit(["ls-tree", "-d", "-z", "HEAD"], dir);
    const lines = listed.code === 0 ? listed.stdout.split("\0").filter(Boolean) : [];
    // "040000 tree <hash>\t<name>"
    return new Map(lines.map((line) => [line.slice(line.indexOf("\t") + 1), line.split(/[ \t]/)[2]!]));
  };

  /**
   * Every place a board's backup has been, newest first, each with the commits it was there: its folder, the names that had
   * before a rename, and "" for the repo's root before folders. Found by following its manifest across the commits that
   * moved it, back to the one that made it. What had the name before that is another board's, unless its manifest says
   * that this one was deleted and written again.
   */
  const placesOf = async (folder: string): Promise<Place[]> => {
    const places: Place[] = [];
    let place = folder;
    let until: string | null = null;
    for (;;) {
      const path = place ? `${place}/manifest.json` : "manifest.json";
      const from = until ? `${until}^` : "HEAD";
      const moves = await runGit(["log", "--follow", "--name-status", "--format=%x1e%H", from, "--", path], dir);
      const commits = moves.code === 0 ? moves.stdout.split("\x1e").slice(1) : [];
      let made: string | null = null;
      for (const commit of commits) {
        const [sha = "", line = ""] = commit.split("\n").filter(Boolean);
        const [change = "", before = ""] = line.split("\t");
        // Written, and not committed yet: what the log has is of a folder that was deleted.
        if (change.startsWith("D")) return places;
        // Git goes on from a copy too, which two boards' manifests look like: that one is another board's.
        if (!/^[RAC]/.test(change)) continue;
        places.push({ place, since: sha, until });
        if (!change.startsWith("R")) {
          made = sha;
          break;
        }
        place = before.includes("/") ? before.slice(0, before.lastIndexOf("/")) : "";
        until = sha;
      }
      if (!made || !place) return places;
      const gone = await runGit(
        ["log", "-n1", "--diff-filter=D", "--format=%H", `${made}^`, "--", `${place}/manifest.json`],
        dir,
      );
      const deleted = gone.code === 0 ? gone.stdout.trim() : "";
      const owner = deleted && (await ownerAt(made, place));
      if (!owner || owner !== (await ownerAt(`${deleted}^`, place))) return places;
      until = deleted;
    }
  };

  /** Where a commit has the board that is in `folder` now; null when it is from before the board was backed up. */
  const placeAt = async (folder: string, commit: string): Promise<string | null> => {
    for (const { place, since } of await placesOf(folder)) {
      if ((await runGit(["merge-base", "--is-ancestor", since, commit], dir)).code === 0) return place;
    }
    return null;
  };

  /** When what `commit` has in the folder `place` was saved; null when that can't be told. */
  const savedAt = async (commit: string, place: string): Promise<string | null> => {
    const lines = await runGit(["log", "-n10", "--format=%cI%x1f%s", commit, "--", place], dir);
    if (lines.code !== 0) return null;
    const all = lines.stdout.split("\n").filter(Boolean);
    const [at] = (all.find((line) => !MOVED_FOLDER.test(line.split("\x1f")[1] ?? "")) ?? "").split("\x1f");
    return at ? new Date(at).toISOString() : null;
  };

  /**
   * The commits that saved a board, newest first: a page of them, those `before` the last one of the page before. Named by
   * that commit, not counted, as a run in between puts new ones on top.
   */
  const history = async (
    folder: string,
    { limit = HISTORY_PAGE, before }: { limit?: number; before?: string | undefined } = {},
  ): Promise<BackupHistory> => {
    const found: BackupCommit[] = [];
    // One more than the page tells whether there are earlier ones. A later page reads them all, to find where it starts.
    const enough = before ? Infinity : limit + 1;
    const add = async (...args: string[]) => {
      const most = before ? [] : [`-n${enough + 10}`];
      const lines = await git("log", ...most, "--format=%H%x1f%h%x1f%cI%x1f%s", ...args);
      for (const line of lines.split("\n").filter(Boolean)) {
        const [commit = "", shortCommit = "", at = "", subject = ""] = line.split("\x1f");
        if (MOVED_FOLDER.test(subject)) continue;
        found.push({ commit, shortCommit, committedAt: new Date(at).toISOString(), subject });
      }
    };
    for (const { place, since, until } of await placesOf(folder)) {
      if (found.length >= enough) break;
      // The root's dump entries stand for the flat dump that was moved into this folder.
      await add(until ? `${until}^` : "HEAD", `^${since}`, "--", ...(place ? [place] : DUMP_ENTRIES));
      await add("--no-walk", since);
    }
    // By the start of it too, as a person types what a list shows.
    const from = before ? found.findIndex(({ commit }) => commit.startsWith(before.toLowerCase())) + 1 : 0;
    if (before && from === 0) throw new AppError("NOT_FOUND", "The backups changed on GitHub: open this again");
    return { commits: found.slice(from, from + limit), more: found.length > from + limit };
  };

  /**
   * Checks a commit out into a temporary worktree outside the clone, hands that to `fn`, and removes it. The clone's own
   * working tree and branch are never touched, so a run can go on beside it.
   */
  const withTree = async <T>(ref: string, fn: (tree: string, commit: string) => T | Promise<T>): Promise<T> => {
    if (!COMMIT_REF.test(ref)) throw new AppError("VALIDATION", `Not a commit: ${ref}`);
    const resolved = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], dir);
    if (resolved.code !== 0) throw new AppError("NOT_FOUND", `The backup repository has no commit ${ref}`);
    const commit = resolved.stdout.trim();
    const tree = mkdtempSync(join(tmpdir(), `${BRAND.id}-restore-`));
    try {
      await git("worktree", "add", "--detach", "--quiet", tree, commit);
      return await fn(tree, commit);
    } finally {
      await runGit(["worktree", "remove", "--force", tree], dir);
      rmSync(tree, { recursive: true, force: true });
      await runGit(["worktree", "prune"], dir);
    }
  };

  return {
    dir,
    exists,
    repository,
    folders: () => machineFolders(dir),
    /** Every name at the top of the clone, which a new folder can't take. */
    names: () => (existsSync(dir) ? readdirSync(dir) : []),
    prepare,
    pull,
    push,
    commitAll,
    moveFlat,
    discard,
    hasCommitted,
    trees,
    placeAt,
    history,
    savedAt,
    withTree,
  };
}
