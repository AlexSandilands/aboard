import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isLockedError, normalizeWorkspaceKey } from "@repo/contracts";
import type { RunGit } from "../integrations/backup/backup.ts";
import { canonicalPath, folderKey } from "./worktrees.ts";

// One `git fetch origin` at a time per repository (docs/features/sail.md#runners). Two fetches in one checkout
// race for its ref locks and the loser fails, which is how parallel T3 launches lost their workspaces: each one's
// worktree starts with a fetch. Sail's T3 launches hold the gate until T3 has fetched, and its other fetches (an epic's
// branch, its headless worktrees', a check's) wait for it. A user's own don't: a hold can last minutes. Those, which
// may then meet one of Sail's, try again when git says a ref is locked (`retryLockedGit`).

export interface RepoGate {
  /**
   * Runs `fn` once every earlier holder of `repo` is done, in the order they asked. A throw releases it too. `repo` is
   * any folder of the repository: a checkout and its worktrees share one gate. Never ask for it again inside `fn`, which
   * would wait for itself.
   */
  run<T>(repo: string, fn: () => Promise<T>): Promise<T>;
}

/**
 * What names a repository's refs, which a checkout shares with its worktrees: its common git folder. Read from the files
 * and not asked of git, so holders queue in the order they asked. The folder itself where there is no telling.
 */
function refsKey(repo: string): string {
  try {
    for (let dir = canonicalPath(repo); ; dir = dirname(dir)) {
      const dotGit = join(dir, ".git");
      if (existsSync(dotGit)) {
        if (statSync(dotGit).isDirectory()) return folderKey(dotGit);
        // A linked worktree's `.git` is a file naming its own git folder, whose `commondir` names the shared one.
        const own = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
        if (!own) break;
        const gitDir = resolve(dir, own);
        const common = join(gitDir, "commondir");
        return folderKey(existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir);
      }
      if (dirname(dir) === dir) break;
    }
  } catch {
    // Unreadable: git says so itself when it runs there.
  }
  return normalizeWorkspaceKey(repo);
}

export function createRepoGate(): RepoGate {
  // The tail of each repository's queue: the promise the next holder waits for.
  const tails = new Map<string, Promise<void>>();
  return {
    run(repo, fn) {
      const key = refsKey(repo);
      const before = tails.get(key) ?? Promise.resolve();
      const result = before.then(fn);
      // The next holder waits for this one to end, however it ends; the last one out leaves nothing behind.
      const tail: Promise<void> = result
        .catch(() => undefined)
        .finally(() => {
          if (tails.get(key) === tail) tails.delete(key);
        })
        .then(() => undefined);
      tails.set(key, tail);
      return result;
    },
  };
}

/** `runGit` with every `git fetch` going through the gate of the repository it runs in. */
export function gateFetches(runGit: RunGit, gate: RepoGate): RunGit {
  return (args, cwd, env, signal) =>
    args[0] === "fetch" ? gate.run(cwd, () => runGit(args, cwd, env, signal)) : runGit(args, cwd, env, signal);
}

/** How long a git command that met a lock waits before each new try. */
export const LOCKED_GIT_WAITS_MS: readonly number[] = [250, 1_000, 3_000];

/** What is tried again: it writes refs in a repository others work in, and made nothing when a lock refused it. */
const retriesLocked = (args: readonly string[]): boolean =>
  args[0] === "fetch" || (args[0] === "worktree" && args[1] === "add");

/**
 * `runGit` with a `git fetch` or `git worktree add` that met another git in the same repository (`isLockedError`) tried
 * again after a short wait, a few times. For what doesn't queue at the gate, and for what does but may meet those, or a
 * git of the user's own.
 */
export function retryLockedGit(runGit: RunGit, waits: readonly number[] = LOCKED_GIT_WAITS_MS): RunGit {
  return async (args, cwd, env, signal) => {
    if (!retriesLocked(args)) return runGit(args, cwd, env, signal);
    // In English whatever the user's language, since what git says decides.
    const english = { ...env, LC_ALL: "C" };
    for (const wait of waits) {
      const result = await runGit(args, cwd, english, signal);
      if (result.code === 0 || !isLockedError(`${result.stderr}\n${result.stdout}`)) return result;
      await new Promise((done) => setTimeout(done, wait));
      signal?.throwIfAborted();
    }
    return runGit(args, cwd, english, signal);
  };
}
