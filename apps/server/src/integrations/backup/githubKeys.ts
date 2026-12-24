import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, deployKeyFailure, type DeployKeyCheck } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { SecretsService } from "../../services/access/secrets.ts";
import { isBackupRepo } from "../../services/backup/repo.ts";
import { REPO_BOILERPLATE, type RunGit } from "./backup.ts";
import { createKeyPair, gitWithKey, type KeyPair } from "./deployKey.ts";

// How the backup signs in to its owner's GitHub repository (docs/features/backup.md#connecting-a-repository). There is room
// for two keys: the one in use, and the next one, which takes over once it is known to work, so replacing a key or
// changing the repository never leaves the boards without a backup.

/** The names of the two in the server's secrets. A board's own had the same, before there was one backup for all. */
export const KEY_IN_USE = "backup-key";
export const NEXT_KEY = "backup-key-next";
const ASK_GITHUB_MS = 10_000;

interface StoredKey extends KeyPair {
  /** `owner/name`. */
  repository: string;
}

export const urlOf = (repository: string) => `https://github.com/${repository}`;
export const keysUrlOf = (repository: string) => `${urlOf(repository)}/settings/keys`;
export const remoteOf = (repository: string) => `git@github.com:${repository}.git`;

/** The keys the backup signs in with, and its git, which uses the one in use. */
export function createBackupKeys({ secrets, runGit, ssh }: { secrets: SecretsService; runGit: RunGit; ssh?: string }) {
  const read = (slot: string): StoredKey | null => {
    const secret = secrets.get(slot);
    return secret.state === "ok" ? (JSON.parse(secret.value) as StoredKey) : null;
  };
  const gitOf = (slot: string) =>
    gitWithKey(
      runGit,
      {
        privateKey: () => read(slot)?.privateKey ?? null,
        noKey: () =>
          new AppError(
            "VALIDATION",
            secrets.get(slot).state === "unreadable"
              ? "The key for GitHub can't be read any more, because the server's cookie secret changed: replace the key"
              : "There is no key for GitHub: connect the repository again",
          ),
      },
      ssh,
    );
  const nextGit = gitOf(NEXT_KEY);

  /** What the repository holds, which the next key can read. Throws what git says when it can't. */
  const contentOf = async (repository: string): Promise<DeployKeyCheck["content"]> => {
    const scratch = mkdtempSync(join(tmpdir(), `${BRAND.id}-remote-check-`));
    const git = async (...args: string[]) => {
      const result = await nextGit(args, scratch);
      if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim());
      return result.stdout.trim();
    };
    try {
      if (!(await git("ls-remote", "--heads", "--", remoteOf(repository)))) return "empty";
      // Only the latest commit is needed to see what it holds.
      const clone = join(scratch, "repo");
      await git("clone", "--quiet", "--depth", "1", "--", remoteOf(repository), clone);
      // With branches and no default one, git leaves the folder empty.
      const files = existsSync(clone) ? readdirSync(clone).filter((name) => name !== ".git") : [];
      if (files.every((name) => REPO_BOILERPLATE.test(name))) return "empty";
      try {
        return isBackupRepo(clone) ? "backup" : "other";
      } catch {
        // A manifest or backup.json of another app's.
        return "other";
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  /** Starts a push that changes nothing: GitHub says whether the key may, before it asks what is pushed. */
  const tryPush = async (repository: string) => {
    const scratch = mkdtempSync(join(tmpdir(), `${BRAND.id}-push-check-`));
    try {
      const who = ["-c", `user.name=${BRAND.name}`, "-c", `user.email=${BRAND.id}@localhost`];
      for (const args of [
        ["init", "--quiet"],
        [...who, "commit", "--quiet", "--allow-empty", "-m", "Check"],
        ["push", "--dry-run", "--quiet", "--", remoteOf(repository), `HEAD:refs/heads/${BRAND.id}-check`],
      ]) {
        const result = await nextGit(args, scratch);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim());
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  return {
    /** The backup's git. */
    git: gitOf(KEY_IN_USE),
    inUse: () => read(KEY_IN_USE),
    next: () => read(NEXT_KEY),
    /** The key for a repository that waits to be used there, made now unless there is one already. */
    nextFor(repository: string): StoredKey {
      const waiting = read(NEXT_KEY);
      if (waiting?.repository === repository) return waiting;
      const key = { repository, ...createKeyPair(`${BRAND.id}-backup`) };
      secrets.set(NEXT_KEY, JSON.stringify(key));
      return key;
    },
    /** Whether the next key can push to `repository`, and what that holds. */
    async tryNext(repository: string): Promise<Pick<DeployKeyCheck, "status" | "message" | "content">> {
      try {
        const content = await contentOf(repository);
        await tryPush(repository);
        return { status: "ready", message: null, content };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { status: deployKeyFailure(message), message, content: null };
      }
    },
    /** The next key is the one in use from now on. */
    promote(key: StoredKey) {
      secrets.set(KEY_IN_USE, JSON.stringify(key));
      secrets.remove(NEXT_KEY);
    },
    forget() {
      secrets.remove(KEY_IN_USE);
      secrets.remove(NEXT_KEY);
    },
  };
}

/** Asks GitHub whether anybody can read a repository, the way git would without signing in. Null: it can't be told. */
export async function isPublic(repository: string, request: typeof fetch): Promise<boolean | null> {
  try {
    const res = await request(`${urlOf(repository)}.git/info/refs?service=git-upload-pack`, {
      signal: AbortSignal.timeout(ASK_GITHUB_MS),
    });
    await res.body?.cancel();
    if (res.ok) return true;
    // GitHub answers the same for one that isn't there.
    return res.status === 401 || res.status === 404 ? false : null;
  } catch {
    return null;
  }
}
