import {
  BRAND,
  deployKeyFailure,
  type BackupStatus,
  type BucketStatus,
  type CloudBackups,
  type DeployKeyCheck,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";

/** A check or outcome in words, and whether setup can go on. */
export interface RemoteVerdict {
  /** Whether setup can go on with this remote. */
  ok: boolean;
  tone: "success" | "warning" | "error";
  message: string;
}

/** GitHub's page for a new repository, filled in: private, and named after the product. */
export const NEW_REPOSITORY_URL = `https://github.com/new?${new URLSearchParams({
  name: `${BRAND.id}-backup`,
  description: `Backups of the ${BRAND.name} board`,
  visibility: "private",
}).toString()}`;

/** Whether the server is copied anywhere but to its own disk. */
export const hasBackup = (backups: CloudBackups): boolean => backups.bucket !== null || backups.repository !== null;

/** The folder another board has under the name this one would take, ignoring case as Windows and macOS do. */
const takenFolder = (check: DeployKeyCheck, name: string) =>
  check.machines.find((m) => !m.current && m.instanceId !== null && m.folder.toLowerCase() === name.toLowerCase());

/** Whether the key works, in words, and what to do when it doesn't. */
export function keyVerdict(check: DeployKeyCheck): RemoteVerdict {
  switch (check.status) {
    case "key_missing":
      return {
        ok: false,
        tone: "warning",
        message:
          "GitHub doesn't know this key yet. Add it on the deploy keys page, then check again. If that page isn't " +
          "found, the repository's address is wrong.",
      };
    case "read_only":
      return {
        ok: false,
        tone: "warning",
        message:
          "The key can read the repository but not write to it. GitHub can't change that afterwards: delete the key " +
          "there, and add it again with Allow write access ticked.",
      };
    case "not_found":
      return {
        ok: false,
        tone: "error",
        message:
          "GitHub knows this key, but not for this repository. It was added to another one, or this one is gone.",
      };
    case "error":
      return { ok: false, tone: "error", message: check.message || "GitHub couldn't be asked." };
    case "ready":
      break;
  }
  if (check.content === "other") {
    return {
      ok: false,
      tone: "error",
      message: "The repository holds other files. Use an empty one, or one that already holds backups.",
    };
  }
  return { ok: true, tone: "success", message: "The key works, and can write to the repository." };
}

/** What went wrong with a backup: in words when GitHub turned the key away, else what git said. */
export function backupProblem(error: string): string {
  switch (deployKeyFailure(error)) {
    case "key_missing":
      return "GitHub doesn't accept the key any more: it was deleted there. Replace the key to go on backing up.";
    case "read_only":
      return "The key can't write to the repository. Replace it, and tick Allow write access when you add the new one.";
    case "not_found":
      return "GitHub doesn't open this repository to the key. Was it deleted, or the key added to another one?";
    case "error":
      return error;
  }
}

/**
 * How connecting a repository, or giving it a new key, ended. A run without an error leaves the repository up to date,
 * whether or not it had anything to push: one connected again often has it all.
 */
export function connectOutcome(status: BackupStatus, repository: string): RemoteVerdict {
  return status.lastError
    ? {
        ok: false,
        tone: "error",
        message: `The backup failed, and is tried again by itself. ${backupProblem(status.lastError)}`,
      }
    : { ok: true, tone: "success", message: `The board is backed up to ${repository}.` };
}

/** What the folder's name leads to: what is already in the repository, and a name another board has. */
export function folderVerdict(check: DeployKeyCheck, name: string): RemoteVerdict {
  const taken = takenFolder(check, name);
  if (taken) {
    return {
      ok: false,
      tone: "warning",
      message: `Another board backs up into ${taken.folder}/: choose another name.`,
    };
  }
  const others = check.machines.filter((m) => !m.current).map((m) => `${m.folder}/`);
  return {
    ok: name !== "",
    tone: "success",
    message: others.length > 0 ? `Other boards back up here too: ${others.join(", ")}` : "",
  };
}

export const PUBLIC_REPOSITORY =
  "This repository is public: anybody can read the board in it. Make it private on GitHub, under Settings → General.";

const images = (n: number) => `${n} image${n === 1 ? "" : "s"}`;

/** The state of the copies in the bucket, as lines: how far each is, and what is wrong with it. */
export function bucketLines(bucket: BucketStatus): Array<{ text: string; error: string | null }> {
  const { database, images: copies } = bucket;
  const left = [
    copies.waiting > 0 ? `${images(copies.waiting)} still to copy` : null,
    copies.missing > 0 ? `${copies.missing} without a file on the server` : null,
  ].filter(Boolean);
  return [
    {
      text: database.lastCopiedAt
        ? `Database: last change copied ${formatRelativeTimeLabel(database.lastCopiedAt)}`
        : "Database: nothing copied yet",
      // Both copies usually fail for the same reason, which is said once, under the last line.
      error: database.error === copies.error ? null : database.error,
    },
    {
      text: [`Images: ${copies.copied} copied`, ...left].join(" · "),
      error: copies.error,
    },
  ];
}
