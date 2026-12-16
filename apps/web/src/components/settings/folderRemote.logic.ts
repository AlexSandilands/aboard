import type { Project, RepositoryElsewhere } from "@repo/contracts";

/*
 * A Cortex project keyed by a folder on a machine whose folder has gained a git remote since
 * (docs/features/cortex.md#projects-by-machine-and-folder): what the Folder row offers for it.
 */

/** The address the folder's git remote has, when the board has seen one; null otherwise. */
export const noticedRemote = (project: Pick<Project, "repository" | "onMachine">): string | null =>
  (!project.repository && project.onMachine?.remote) || null;

export type RemoteNotice =
  /** No project of that repository anywhere: key this one by it. */
  | { kind: "key"; remote: string }
  /** One on this board already: agents' calls naming the repository go to it, and merging two isn't offered. */
  | { kind: "here"; remote: string; project: Pick<Project, "id" | "title"> }
  /** One on another board of the server: move this project there, into it. */
  | { kind: "elsewhere"; remote: string; found: RepositoryElsewhere };

/**
 * What to offer for `project`'s noticed remote, given this board's projects and those of the repository on the other
 * boards (empty while unknown, or for someone who can't see the other boards); null when there's nothing to say.
 */
export function remoteNotice(
  project: Pick<Project, "id" | "repository" | "onMachine">,
  projects: readonly Pick<Project, "id" | "title" | "repository" | "archivedAt">[],
  elsewhere: readonly RepositoryElsewhere[],
): RemoteNotice | null {
  const remote = noticedRemote(project);
  if (!remote) return null;
  const ofRemote = projects.filter((p) => p.id !== project.id && p.repository === remote);
  const here = ofRemote.find((p) => !p.archivedAt) ?? ofRemote[0];
  if (here) return { kind: "here", remote, project: { id: here.id, title: here.title } };
  const [found] = elsewhere;
  return found ? { kind: "elsewhere", remote, found } : { kind: "key", remote };
}
