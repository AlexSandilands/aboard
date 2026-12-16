import type { CarriedTask, CopiedProject, Project, TaskSummary } from "@repo/contracts";
import type { RunGit } from "../backup.ts";
import { remoteIdentity } from "./checkouts.ts";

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
  return { task, project: await copiedProject(project, machineId, runGit) };
}
