import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { BackupManifest, githubRepositoryOf } from "@repo/contracts";
import { childEnvironment, GIT_LOCATION_VARS } from "../integrations/childEnv.ts";

/** In the data dir: clones with backups that GitHub doesn't have, once nothing backs up to them any more. */
export const UNPUSHED_FOLDER = "unpushed-backups";

/**
 * Deletes a clone nothing backs up to any more, but only when GitHub has every commit in it: a backup made offline, or kept on
 * a branch as it couldn't be pushed, may be all there is of a task deleted since. Any other is moved to a folder of its own,
 * named `name`, whose path this returns. `gone` says that GitHub has lost what was pushed there too.
 */
export function letGoOfClone(
  clone: string,
  { homeDir, name, gone = false }: { homeDir: string; name: string; gone?: boolean },
): string | null {
  if (!existsSync(join(clone, ".git")) || onGithub(clone, gone)) {
    rmSync(clone, { recursive: true, force: true, maxRetries: 3 });
    return null;
  }
  const wanted = join(homeDir, UNPUSHED_FOLDER, name);
  let kept = wanted;
  for (let n = 2; existsSync(kept); n += 1) kept = `${wanted}-${n}`;
  mkdirSync(dirname(kept), { recursive: true });
  renameSync(clone, kept);
  return kept;
}

/** Whether GitHub has every commit of a clone, as of its last fetch or push. Where git can't say, it isn't known to. */
const onGithub = (clone: string, gone: boolean): boolean =>
  ask(clone, "rev-list", "--count", "--branches", ...(gone ? [] : ["--not", "--remotes"]))?.trim() === "0";

/** Whether `repository` had the board `instanceId` in `folder` when its clone last fetched or pushed. */
export function wasPushed(
  clone: string,
  { repository, folder, instanceId }: { repository: string; folder: string; instanceId: string },
): boolean {
  if (!existsSync(join(clone, ".git"))) return false;
  // It may still be of the repository before.
  const origin = githubRepositoryOf(ask(clone, "remote", "get-url", "origin") ?? "");
  if (!origin || `${origin.owner}/${origin.repo}` !== repository) return false;
  try {
    const manifest = ask(clone, "show", `@{u}:${folder}/manifest.json`);
    return manifest !== null && BackupManifest.parse(JSON.parse(manifest)).instanceId === instanceId;
  } catch {
    return false;
  }
}

/** What git says about a clone, at once; null when it can't. */
function ask(clone: string, ...args: string[]): string | null {
  const env = childEnvironment({ GIT_TERMINAL_PROMPT: "0" });
  for (const key of GIT_LOCATION_VARS) delete env[key];
  const { status, stdout } = spawnSync("git", args, {
    cwd: clone,
    env,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return status === 0 ? stdout : null;
}
