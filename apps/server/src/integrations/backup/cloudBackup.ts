import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  deployKeyFailure,
  githubRepositoryOf,
  type BackupStatus,
  type CloudBackups,
  type DeployKey,
  type DeployKeyCheck,
  type GitHubRepository,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { BackupIntegration, RunGit } from "./backup.ts";
import { readRemoteContent } from "./backupRemote.ts";
import type { BucketIntegration } from "../bucket/index.ts";
import { createKeyPair, gitWithKey, type KeyPair } from "./deployKey.ts";

// A cloud server's backup to its owner's GitHub repository (docs/features/cortex.md#backup-to-a-github-repository). The
// backup itself is backup.ts, as at home; this is how it signs in. There is room for two keys: the one in use, and the
// next one, which takes over once it is known to work, so replacing a key or changing the repository never leaves the
// board without a backup.

const IN_USE = "backup-key";
const NEXT = "backup-key-next";
/** The folder a board in the cloud backs up to unless it is given a name: its host name is a container's random one. */
export const CLOUD_MACHINE_NAME = "cortex";
const ASK_GITHUB_MS = 10_000;

interface StoredKey extends KeyPair {
  /** `owner/name`. */
  repository: string;
}

export interface CloudBackup {
  status(): CloudBackups;
  /** Makes the next key for a repository, or returns the one that waits to be used there. */
  deployKey(repository: string): DeployKey;
  /** Whether the next key can push to its repository. */
  check(): Promise<DeployKeyCheck>;
  /** Backs up with the next key from now on, starting now. Refuses a key that can't push. */
  connect(machineName: string): Promise<BackupStatus>;
  /** Stops backing up, and forgets the keys and the clone. What is on GitHub stays. */
  disconnect(): Promise<void>;
  /** Looks again whether the repository is public; after each backup. */
  afterRun(): void;
}

const nameOf = ({ owner, repo }: GitHubRepository) => `${owner}/${repo}`;
const urlOf = (repository: string) => `https://github.com/${repository}`;
const keysUrlOf = (repository: string) => `${urlOf(repository)}/settings/keys`;
const remoteOf = (repository: string) => `git@github.com:${repository}.git`;

/** The keys a cloud server's backup signs in with, and its git, which uses the one in use. */
export function createBackupKeys(deps: { services: () => Services; runGit: RunGit; ssh?: string }) {
  const secrets = () => deps.services().secrets;
  const read = (slot: string): StoredKey | null => {
    const secret = secrets().get(slot);
    return secret.state === "ok" ? (JSON.parse(secret.value) as StoredKey) : null;
  };
  const gitOf = (slot: string) =>
    gitWithKey(
      deps.runGit,
      {
        privateKey: () => read(slot)?.privateKey ?? null,
        noKey: () =>
          new AppError(
            "VALIDATION",
            secrets().get(slot).state === "unreadable"
              ? "The key for GitHub can't be read any more, because the server's cookie secret changed: replace the key"
              : "There is no key for GitHub: connect the repository again",
          ),
      },
      deps.ssh,
    );
  return {
    /** The backup's git. */
    git: gitOf(IN_USE),
    nextGit: gitOf(NEXT),
    inUse: () => read(IN_USE),
    next: () => read(NEXT),
    makeNext(repository: string): StoredKey {
      const key = { repository, ...createKeyPair(`${BRAND.id}-backup`) };
      secrets().set(NEXT, JSON.stringify(key));
      return key;
    },
    /** The next key is the one in use from now on. */
    promote(key: StoredKey) {
      secrets().set(IN_USE, JSON.stringify(key));
      secrets().remove(NEXT);
    },
    forget() {
      secrets().remove(IN_USE);
      secrets().remove(NEXT);
    },
  };
}
export type BackupKeys = ReturnType<typeof createBackupKeys>;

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

export function createCloudBackup(deps: {
  services: () => Services;
  keys: BackupKeys;
  backup: Pick<BackupIntegration, "run" | "idle" | "reset">;
  bucket: Pick<BucketIntegration, "status"> | null;
  /** The clone, which the server keeps to itself. */
  cloneDir: string;
  instanceId: string;
  /** A board beside the server's first one has a name of its own from the start; null for the first. */
  defaultMachineName: () => string | null;
  /** The remote another board here is backed up to. */
  otherRemote: () => string | null;
  fetch: typeof fetch;
}): CloudBackup {
  const { keys, backup } = deps;
  const settings = () => deps.services().settings;
  let publicNow: { repository: string; value: boolean | null } | null = null;

  const repositoryOf = (remote: string | null): string | null => {
    const found = githubRepositoryOf(remote ?? "");
    return found && nameOf(found);
  };
  const connected = () => repositoryOf(settings().get().backupRemote);
  const askPublic = async (repository: string) => {
    const value = await isPublic(repository, deps.fetch);
    // An answer that says nothing doesn't take back one that did.
    if (value !== null || publicNow?.repository !== repository) publicNow = { repository, value };
    return value;
  };

  const nextKey = (): StoredKey => {
    const key = keys.next();
    if (!key) throw new AppError("CONFLICT", "There is no new key to check: choose the repository again");
    return key;
  };

  /** Starts a push that changes nothing: GitHub says whether the key may, before it asks what is pushed. */
  const tryPush = async (repository: string) => {
    const scratch = mkdtempSync(join(tmpdir(), `${BRAND.id}-push-check-`));
    try {
      const who = ["-c", `user.name=${BRAND.name}`, "-c", `user.email=${BRAND.id}@localhost`];
      for (const args of [
        ["init", "--quiet"],
        [...who, "commit", "--quiet", "--allow-empty", "-m", "Check"],
      ]) {
        const made = await keys.nextGit(args, scratch);
        if (made.code !== 0) return made;
      }
      const push = ["push", "--dry-run", "--quiet", "--", remoteOf(repository), `HEAD:refs/heads/${BRAND.id}-check`];
      return await keys.nextGit(push, scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  const check = async (): Promise<DeployKeyCheck> => {
    const { repository } = nextKey();
    const [content, isOpen] = await Promise.all([
      readRemoteContent(remoteOf(repository), { runGit: keys.nextGit, instanceId: deps.instanceId }),
      askPublic(repository),
    ]);
    const failed = (message: string): DeployKeyCheck => ({
      status: deployKeyFailure(message),
      message,
      content: null,
      machines: [],
      public: isOpen,
    });
    if (content.status !== "reachable") return failed(content.message ?? "");
    const push = await tryPush(repository);
    if (push.code !== 0) return failed((push.stderr || push.stdout).trim());
    return {
      status: "ready",
      message: null,
      content: content.content,
      machines: content.machines,
      public: isOpen,
    };
  };

  return {
    status() {
      const repository = connected();
      return {
        bucket: deps.bucket?.status() ?? null,
        repository: repository
          ? {
              name: repository,
              url: urlOf(repository),
              keysUrl: keysUrlOf(repository),
              keyReadable: keys.inUse() !== null,
              public: publicNow?.repository === repository ? publicNow.value : null,
            }
          : null,
        otherBoardsRepository: repositoryOf(deps.otherRemote()),
      };
    },

    deployKey(text) {
      const found = githubRepositoryOf(text);
      if (!found) throw new AppError("VALIDATION", "Paste the address of a repository on GitHub");
      const repository = nameOf(found);
      const waiting = keys.next();
      const key = waiting?.repository === repository ? waiting : keys.makeNext(repository);
      const { machineName, machineNameIsDefault } = settings().get();
      return {
        repository,
        publicKey: key.publicKey,
        keysUrl: keysUrlOf(repository),
        machineName: machineNameIsDefault ? (deps.defaultMachineName() ?? CLOUD_MACHINE_NAME) : machineName,
      };
    },

    check,

    async connect(machineName) {
      const key = nextKey();
      const found = await check();
      if (found.status !== "ready") {
        throw new AppError("CONFLICT", `${key.repository} can't be backed up to yet: ${found.message}`);
      }
      if (found.content === "other") {
        throw new AppError("CONFLICT", `${key.repository} holds something else: choose an empty repository`);
      }
      const taken = found.machines.find(
        (m) => !m.current && m.instanceId !== null && m.folder.toLowerCase() === machineName.toLowerCase(),
      );
      if (taken) {
        throw new AppError("CONFLICT", `${key.repository} already has a folder ${taken.folder}: choose another name`);
      }
      await backup.idle();
      // The clone is of the repository before, or of one deleted and made again under the same name, which then lacks
      // this board's folder. The first backup writes the whole board into a new clone.
      if (connected() !== key.repository || !found.machines.some((m) => m.current)) {
        rmSync(deps.cloneDir, { recursive: true, force: true });
        backup.reset();
      }
      keys.promote(key);
      settings().update({ backupRemote: remoteOf(key.repository), backupEnabled: true, machineName });
      return backup.run();
    },

    async disconnect() {
      settings().update({ backupEnabled: false, backupRemote: null });
      keys.forget();
      await backup.idle();
      rmSync(deps.cloneDir, { recursive: true, force: true });
      backup.reset();
    },

    afterRun() {
      const repository = connected();
      if (repository) void askPublic(repository);
    },
  };
}
