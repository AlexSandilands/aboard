import { repositoryAddressOf, type Project } from "@repo/contracts";
import type { EventBus } from "../bus.ts";
import type { Services } from "../services/types.ts";
import type { RunGit } from "./backup.ts";
import { messageOf, type Logger } from "./util.ts";

// Gives each project with a folder the address of its repository, read from the folder's `origin`
// (docs/features/cortex.md#projects-by-repository). Read when the board starts, and again when a project has none after
// a change: it is new, its folder moved, or its address was cleared. An address that is there is never replaced.

export interface RepositoryAddresses {
  start(): void;
  stop(): void;
  /** Settles once every folder asked about so far has been read; for tests. */
  idle(): Promise<void>;
}

export function createRepositoryAddresses(deps: {
  services: () => Services;
  bus: EventBus;
  runGit: RunGit;
  log?: Logger;
}): RepositoryAddresses {
  // Folders that named no repository, by project: any change to a project asks again, and git's answer is the same.
  const without = new Map<string, string>();
  let queue = Promise.resolve();
  let unsubscribe: (() => void) | null = null;

  const read = async (id: string) => {
    if (!unsubscribe) return;
    const project = deps
      .services()
      .projects.list({ includeArchived: true })
      .find((p) => p.id === id);
    const root = project?.workspaceRoot;
    if (!root || project.repository || without.get(id) === root) return;
    // A folder that is gone, isn't a repository or has no `origin` has no address, which is no error.
    const origin = await deps.runGit(["remote", "get-url", "origin"], root).catch(() => null);
    const address = origin?.code === 0 ? repositoryAddressOf(origin.stdout) : null;
    if (!unsubscribe) return;
    if (address) deps.services().projects.fillRepository(id, root, address);
    else without.set(id, root);
  };

  // One at a time: a board with many projects shouldn't start a git for each at once as it starts.
  const consider = (project: Project) => {
    if (!project.workspaceRoot || project.repository) return;
    queue = queue
      .then(() => read(project.id))
      .catch((error: unknown) => {
        (deps.log ?? console).warn(`[projects] couldn't read ${project.title}'s repository: ${messageOf(error)}`);
      });
  };
  const considerAll = () => {
    without.clear();
    for (const project of deps.services().projects.list({ includeArchived: true })) consider(project);
  };

  return {
    start() {
      unsubscribe ??= deps.bus.subscribe((event) => {
        if (event.type === "project.upserted") consider(event.project);
        else if (event.type === "board.reset") considerAll();
      });
      considerAll();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
    },
    idle: () => queue,
  };
}
