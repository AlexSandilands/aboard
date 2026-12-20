import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, type BackupRemoteCheck } from "@repo/contracts";
import { isBackupRepo, machineFolders } from "../../services/backup/repo.ts";
import { REPO_BOILERPLATE, type RunGit } from "./backup.ts";

/** Sorts git's complaint about a remote it can't read into what the dialog tells the user to do. */
export function remoteFailure(stderr: string): Exclude<BackupRemoteCheck["status"], "reachable"> {
  // Checked first: GitHub answers "Repository not found" for a private repo the signed-in account can't see, too.
  if (/repository not found|not found|does not appear to be a git repository|does not exist/i.test(stderr)) {
    return "not_found";
  }
  if (/authentication failed|could not read username|terminal prompts disabled|permission denied|403/i.test(stderr)) {
    return "auth_failed";
  }
  return "error";
}

/** Whether `runGit` can read the remote, and what it holds. */
export async function readRemoteContent(
  remote: string,
  deps: { runGit: RunGit; instanceId: string },
): Promise<BackupRemoteCheck> {
  const scratch = mkdtempSync(join(tmpdir(), `${BRAND.id}-remote-check-`));
  try {
    const heads = await deps.runGit(["ls-remote", "--heads", "--", remote], scratch);
    if (heads.code !== 0) {
      const message = (heads.stderr || heads.stdout).trim();
      return { status: remoteFailure(message), message, content: null, machines: [] };
    }
    if (!heads.stdout.trim()) return { status: "reachable", message: null, content: "empty", machines: [] };
    // Only the latest commit is needed to see what the repo holds.
    const clone = join(scratch, "repo");
    const cloned = await deps.runGit(["clone", "--quiet", "--depth", "1", "--", remote, clone], scratch);
    if (cloned.code !== 0) {
      const message = (cloned.stderr || cloned.stdout).trim();
      return { status: remoteFailure(message), message, content: null, machines: [] };
    }
    let backup: boolean;
    try {
      backup = isBackupRepo(clone);
    } catch {
      // A manifest or backup.json of another app's.
      backup = false;
    }
    if (!backup) {
      const files = readdirSync(clone).filter((name) => name !== ".git");
      const content = files.every((name) => REPO_BOILERPLATE.test(name)) ? "empty" : "other";
      return { status: "reachable", message: null, content, machines: [] };
    }
    const machines = machineFolders(clone).map((f) => ({
      folder: f.folder,
      instanceId: f.instanceId,
      machineName: f.machineName,
      current: f.instanceId === deps.instanceId,
      lastCommitAt: null,
    }));
    return { status: "reachable", message: null, content: "backup", machines };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
