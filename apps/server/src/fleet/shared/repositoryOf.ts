import {
  asCarried,
  remoteRepo,
  type CarriedTask,
  type CopiedProject,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import type { RunGit } from "../../integrations/backup/backup.ts";

/** `host/owner/repo`, lower case: what makes two checkouts the same project. Null for a URL that names none. */
export function remoteIdentity(url: string): string | null {
  const repo = remoteRepo(url.trim());
  return repo ? `${repo.host}/${repo.repo}` : null;
}

/**
 * The URL git fetches a folder's `origin` from, or "" for none: the first of several (it only pushes to the others),
 * counted from after an empty one, which clears those before it. As configured: `git remote get-url` applies `insteadOf`
 * rewrites, which can name a mirror or a local path. `gitDir` reads that repository alone, never one around the folder.
 * Throws when git can't read the config.
 */
export async function configuredOrigin(folder: string, runGit: RunGit, gitDir?: string): Promise<string> {
  const of = gitDir ? [`--git-dir=${gitDir}`] : [];
  const result = await runGit([...of, "config", "--get-all", "remote.origin.url"], folder);
  // What `git config` answers for a key that isn't set.
  if (result.code === 1) return "";
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git config failed in ${folder}`);
  const urls = result.stdout
    .replace(/\r?\n$/, "")
    .split("\n")
    .map((url) => url.trim());
  return urls[urls.lastIndexOf("") + 1] ?? "";
}

/**
 * The repository a machine knows a project by: what its folder's `origin` names, or in the cloud, where a project has no
 * folder, its address. Null without either. The address is fetched over https, as it says nothing of how.
 */
export async function repositoryOf(
  project: Pick<Project, "workspaceRoot" | "repository">,
  runGit: RunGit,
): Promise<{ remote: string; remoteUrl: string } | null> {
  let remoteUrl = project.repository ? `https://${project.repository}` : "";
  if (project.workspaceRoot) {
    const result = await runGit(["remote", "get-url", "origin"], project.workspaceRoot).catch(() => null);
    remoteUrl = result?.code === 0 ? result.stdout.trim() : "";
  }
  const remote = remoteUrl ? remoteIdentity(remoteUrl) : null;
  return remote ? { remote, remoteUrl } : null;
}

/**
 * The project as `machineId` is sent it: its repository, and for a project keyed by a folder on that machine
 * (cortex.md#projects-by-machine-and-folder), the folder, which no other machine is told.
 */
export function folderFor(project: Pick<Project, "onMachine">, machineId: string): Pick<CopiedProject, "folder"> {
  return project.onMachine?.machineId === machineId ? { folder: project.onMachine.folder } : {};
}

/**
 * A project job's target extra for a project keyed by a folder on `machineId` with no repository: the project, so a
 * machine that hasn't run one of its tasks yet, and so has no copy of it, makes one at that folder first. A remote the
 * folder has gained (`onMachine.remote`) changes nothing until the project is keyed by it: it is sent as a carried
 * task's project is, by its folder.
 */
export function folderTarget(project: Project, machineId: string): { project?: CopiedProject } {
  const { folder } = folderFor(project, machineId);
  if (!folder || project.repository) return {};
  return { project: { id: project.id, title: project.title, remote: null, remoteUrl: null, folder } };
}

/** The project as `machineId` is sent it, with its repository read here. */
export async function copiedProject(project: Project, machineId: string, runGit: RunGit): Promise<CopiedProject> {
  const repository = await repositoryOf(project, runGit);
  return {
    id: project.id,
    title: project.title,
    remote: repository?.remote ?? null,
    remoteUrl: repository?.remoteUrl ?? null,
    ...folderFor(project, machineId),
  };
}

/** A task as Cortex sends it with work to the machine it runs on, which keeps no copy (ADR 0042). */
export async function carriedTask(
  task: TaskSummary,
  project: Project,
  machineId: string,
  runGit: RunGit,
): Promise<CarriedTask> {
  return { task: asCarried(task), project: await copiedProject(project, machineId, runGit) };
}
