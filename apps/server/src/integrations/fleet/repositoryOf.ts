import type { Project } from "@repo/contracts";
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
