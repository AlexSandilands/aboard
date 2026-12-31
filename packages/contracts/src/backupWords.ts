import { backupFailure, type BackedUpBoard, type DeployKeyCheck, type OpenRepository } from "./backup.ts";
import { BRAND } from "./brand.ts";

// What the owner is told while a repository is connected for backups, on the page (docs/features/backup.md#the-page) and
// by the commands alike.

export const PUBLIC_REPOSITORY =
  "This repository is public: anybody can read your boards in it. Make it private on GitHub, under Settings → General.";

/** What the owner is told, and has to go on with, before anything goes to a repository that may not be private. */
export const OPEN_REPOSITORY: Record<OpenRepository, string> = {
  public: PUBLIC_REPOSITORY,
  unknown:
    "GitHub didn't say whether this repository is private. If it is public, anybody can read your boards in it. Look on GitHub first.",
};

/** GitHub's page for a new repository, filled in: private, and named after the product. */
export const NEW_REPOSITORY_URL = `https://github.com/new?${[
  ["name", `${BRAND.id}-backup`],
  ["description", `Backups of ${BRAND.name}`],
  ["visibility", "private"],
]
  .map(([name, value]) => `${name}=${encodeURIComponent(value!)}`)
  .join("&")}`;

/** A check or outcome in words. */
export interface KeyProblem {
  tone: "warning" | "error";
  message: string;
}

/** What stands in the way of backing up with the key; null when nothing does. */
export function keyProblem(check: DeployKeyCheck): KeyProblem | null {
  switch (check.status) {
    case "key_missing":
      return {
        tone: "warning",
        message:
          "GitHub doesn't know this key yet. Add it on the deploy keys page, then try again. If that page isn't " +
          "found, the repository's address is wrong.",
      };
    case "read_only":
      return {
        tone: "warning",
        message:
          "The key can read the repository but not write to it. GitHub can't change that afterwards: delete the key " +
          "there, and add it again with Allow write access ticked.",
      };
    case "not_found":
      return {
        tone: "error",
        message:
          "GitHub knows this key, but not for this repository. It was added to another one, or this one is gone.",
      };
    case "error":
      return { tone: "error", message: backupFailure(check.message ?? "") };
    case "ready":
      return check.content === "other"
        ? {
            tone: "error",
            message: "The repository holds other files. Use an empty one, or one that already holds backups.",
          }
        : null;
  }
}

/** The boards in the repository that aren't on Cortex, as themselves or brought back before. */
export const goneBoards = (boards: readonly BackedUpBoard[]): BackedUpBoard[] =>
  boards.filter(({ boardId, broughtBackAs }) => boardId === null && broughtBackAs === null);
