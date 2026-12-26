import {
  linkedAgents,
  mayBeHostAlias,
  repositoryAddressOf,
  repositoryUrl,
  type AddedProject,
  type CreateProjectInput,
  type Project,
  type ProjectOnMachine,
  type UpdatedProject,
  type UpdateProjectInput,
} from "@repo/contracts";
import { randomUUID } from "node:crypto";
import type { EventBus } from "../../bus.ts";
import { AppError } from "../../errors.ts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";
import type { MachineProjects } from "./projects.ts";
import { track } from "../../integrations/loopMonitor.ts";

// A folder on a machine and the repository it is a checkout of (docs/features/cortex.md#adding-a-folder, ADR 0049): a
// folder added as a project is known by its repository when it has one, and a folder project whose folder gains one is
// keyed by it later. Either way the folder stays the project's checkout on that machine.

export interface FolderProjects {
  /**
   * The project of a folder the user adds. The top of a main checkout whose `origin` names a repository is that
   * repository's project, made or found on the board, with the folder as its checkout there; any other folder, or one
   * whose machine can't say or can't use it as a checkout, is a project of the folder itself. So is one whose `origin`
   * may name its host by an SSH alias, unless the board has that repository's project.
   */
  add(onMachine: ProjectOnMachine, input: Pick<CreateProjectInput, "title" | "icon">): Promise<AddedProject>;
  /**
   * Changes a project as the user asked. One that gives a folder project its repository makes the folder its checkout on
   * that machine first, as when it is keyed by itself, and is refused while that machine runs something there: the
   * project stays the folder's. A folder that can't be its checkout, or a machine that can't be asked, doesn't stop it:
   * `note` says the project has no folder there.
   */
  update(projectId: string, input: UpdateProjectInput): Promise<UpdatedProject>;
  /**
   * Keys every folder project whose folder has a repository by now, but those something works in, those whose repository
   * another project has, here or on another board, those whose `origin` may name its host by an SSH alias, and those
   * whose machine can't be asked or refuses. For the timer and for tests.
   */
  keyNoticed(): Promise<void>;
  start(): void;
  stop(): void;
}

/** Changes that come together (a task ends, its run, its links) are one look. */
const SETTLE_MS = 1_000;
/** A thread that stopped being read, or a machine that refused, says nothing when that ends: looked at again then. */
const LOOK_EVERY_MS = 5 * 60_000;
/** How long a folder its machine wouldn't take as the repository's checkout waits before the machine is asked again. */
const REFUSED_RETRY_MS = 10 * 60_000;

export function createFolderProjects(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list">;
  projects: Pick<MachineProjects, "browse" | "state" | "set" | "asCheckout">;
  /** Whether another board of this server has a project of the repository. */
  elsewhere: (address: string) => boolean;
  bus: EventBus;
  log?: Logger;
  now?: () => Date;
}): FolderProjects {
  const log = deps.log ?? console;
  const now = () => (deps.now ?? (() => new Date()))().getTime();
  /** When a machine last wouldn't take a project's folder as its repository's checkout, and for which. */
  const refused = new Map<string, { what: string; at: number }>();
  let settle: NodeJS.Timeout | null = null;
  let every: NodeJS.Timeout | null = null;
  let unfollow: (() => void) | null = null;

  const machineName = (machineId: string): string => deps.services().fleet.get(machineId).name;

  /** The repository of a folder, when its machine says it is a checkout of one it can use as such; null otherwise. */
  const repositoryIn = async ({ machineId, folder }: ProjectOnMachine) => {
    try {
      const { repository } = await deps.projects.browse(machineId, folder);
      if (!repository) return null;
      const check = await deps.projects.asCheckout(machineId, { id: randomUUID(), title: folder }, repository, folder, {
        dryRun: true,
      });
      return check.ok ? { repository, path: check.path } : null;
    } catch (error) {
      // Away, too old to say, or no such folder: added as a folder, which needs nothing of the machine.
      log.warn(`[fleet] couldn't read the repository of ${folder}: ${messageOf(error)}`);
      return null;
    }
  };

  /** Makes `folder` the project's checkout on the machine unless it has one there; what the user should know of it. */
  const setFolder = async (project: Project, { machineId, folder }: ProjectOnMachine, path: string | null) => {
    const state = deps.projects.state(machineId, project.id);
    if (state === "not-set-up" || state === "missing") {
      try {
        await deps.projects.set(machineId, project.id, folder);
        return null;
      } catch (error) {
        return `Its folder on ${machineName(machineId)} couldn't be set: ${messageOf(error)}`;
      }
    }
    const kept = deps.services().projectFolders.get(machineId, project.id)?.path ?? null;
    return state === "ready" && kept !== null && kept !== path
      ? `Its folder on ${machineName(machineId)} is still ${kept}`
      : null;
  };

  /** Whether an agent or a run of Sail's works on the project, on any machine. */
  const inUse = (projectId: string): boolean => {
    const { tasks, sail } = deps.services();
    const own = tasks.summaries({ projectId });
    const ids = new Set(own.map((task) => task.id));
    return (
      sail.status().active.some((run) => (run.taskId ? ids.has(run.taskId) : run.projectId === projectId)) ||
      own.some((task) => linkedAgents(task, now()).length > 0)
    );
  };

  /** The folder and remote to key the project by now, or null while it is to wait or stay as it is. */
  const toKey = (projectId: string): { project: Project; onMachine: ProjectOnMachine; repository: string } | null => {
    const { projects } = deps.services();
    const project = projects.list().find((p) => p.id === projectId);
    const repository = project?.onMachine?.remote;
    if (!project?.onMachine || project.repository || !repository || projects.lockedForMove(projectId)) return null;
    // No other machine could clone from it, nor would a pull request match it: only the owner knows whether it is one.
    if (mayBeHostAlias(repository)) return null;
    const { machineId } = project.onMachine;
    if (deps.fleet.list().machines.find((m) => m.id === machineId)?.connection !== "connected") return null;
    if (projects.list({ includeArchived: true }).some((p) => p.repository === repository)) return null;
    if (deps.elsewhere(repository) || inUse(projectId)) return null;
    return { project, onMachine: project.onMachine, repository };
  };

  const key = async (projectId: string): Promise<void> => {
    const found = toKey(projectId);
    if (!found) return;
    const { project, onMachine, repository } = found;
    const { machineId, folder } = onMachine;
    const what = `${machineId}\n${folder}\n${repository}`;
    const last = refused.get(projectId);
    if (last?.what === what && now() - last.at < REFUSED_RETRY_MS) return;
    const refusal = async (): Promise<string | null> => {
      try {
        const check = await deps.projects.asCheckout(machineId, project, repository, folder, { dryRun: true });
        if (!check.ok) return check.error ?? "it can't be its checkout";
        // Something may have started there while the machine looked.
        if (!toKey(projectId)) return null;
        // The machine first: a project keyed by a repository with no folder there would have nowhere to run.
        await deps.projects.asCheckout(machineId, project, repository, folder, { dryRun: false });
        // Again, with nothing awaited before the write: another board may have taken the repository meanwhile. The
        // machine keeps the folder it has for the project either way.
        if (!toKey(projectId)) return null;
        const keyed = deps.services().projects.keyByRemote(projectId, onMachine);
        if (keyed) {
          logInfo(log, "fleet", `${keyed.title} is known by ${repository} now, which ${folder} is a checkout of`);
        }
        return null;
      } catch (error) {
        return messageOf(error);
      }
    };
    const why = await refusal();
    if (why === null) {
      refused.delete(projectId);
      return;
    }
    // A subfolder, a worktree: it stays the folder's project, with the notice in its settings.
    if (last?.what !== what) log.warn(`[fleet] ${project.title} stays the project of ${folder}: ${why}`);
    refused.set(projectId, { what, at: now() });
  };

  const keyAll = async (): Promise<void> => {
    const noticed = deps
      .services()
      .projects.list()
      .filter((p) => !p.repository && p.onMachine?.remote);
    for (const { id } of noticed) await key(id);
  };

  /** Whether `update` with this repository would key a folder project by it: what it refuses needn't reach the machine. */
  const canKey = (project: Project, repository: string): boolean => {
    const { projects, fleet } = deps.services();
    const machineId = project.onMachine?.machineId;
    return (
      !project.repository &&
      projects.lockedForMove(project.id) === null &&
      // A machine removed from the board has no folder to keep.
      fleet.list().some((m) => m.id === machineId) &&
      !projects.list({ includeArchived: true }).some((p) => p.repository === repository)
    );
  };

  /**
   * Makes the project's folder the repository's checkout on its machine; why it can't be, for the user, or null once it
   * is. Throws CONFLICT when it can be, but the machine refuses it now (it runs something there).
   */
  const makeCheckout = async (project: Project, repository: string): Promise<string | null> => {
    const { machineId, folder } = project.onMachine!;
    const note = (why: string) => `Its folder on ${machineName(machineId)} couldn't be set: ${why}`;
    try {
      const check = await deps.projects.asCheckout(machineId, project, repository, folder, { dryRun: true });
      if (!check.ok) return note(check.error ?? `${folder} can't be its checkout`);
    } catch (error) {
      return note(messageOf(error));
    }
    try {
      await deps.projects.asCheckout(machineId, project, repository, folder, { dryRun: false });
      return null;
    } catch (error) {
      throw new AppError("CONFLICT", messageOf(error));
    }
  };

  /** One look at a time: two at once would ask a machine twice for the same folder. */
  let looked: Promise<void> = Promise.resolve();
  const keyNoticed = (): Promise<void> => {
    const next = looked.then(keyAll);
    looked = next.catch(() => {});
    return next;
  };

  const look = () => {
    track("folder projects", keyNoticed).catch((error: unknown) =>
      log.warn(`[fleet] couldn't key the folder projects: ${messageOf(error)}`),
    );
  };

  return {
    async add(onMachine, { title, icon }) {
      const { projects } = deps.services();
      const given = { ...(title ? { title } : {}), ...(icon ? { icon } : {}) };
      const found = await repositoryIn(onMachine);
      const ofFolder = projects.ofFolder(onMachine.machineId, onMachine.folder);
      if (!found || ofFolder) {
        // The folder has a project of its own, whose tasks stay with it: it is keyed by the repository like any other.
        if (found) projects.noticeRemote(onMachine.machineId, onMachine.folder, repositoryUrl(found.repository));
        const project = projects.create({ ...given, onMachine });
        return { ...project, outcome: ofFolder ? "restored" : "added", note: null };
      }
      const { repository, path } = found;
      const of = projects.list({ includeArchived: true }).filter((p) => p.repository === repository);
      const existing = of.find((p) => !p.archivedAt) ?? of[0];
      if (existing) {
        const project = existing.archivedAt ? projects.update(existing.id, { archived: false }) : existing;
        const note = await setFolder(project, onMachine, path);
        return { ...projects.get(project.id), outcome: existing.archivedAt ? "restored" : "existing", note };
      }
      if (mayBeHostAlias(repository)) {
        // The folder's settings offer the address, as only the owner knows whether it is one others can reach.
        const { id } = projects.create({ ...given, onMachine });
        projects.noticeRemote(onMachine.machineId, onMachine.folder, repositoryUrl(repository));
        return { ...projects.get(id), outcome: "added", note: null };
      }
      const made = projects.create({ ...given, repository });
      const note = await setFolder(made, onMachine, path);
      // Its tasks run where the folder is, as a folder project's do, until the user says otherwise.
      if (note === null) projects.update(made.id, { runOn: onMachine.machineId });
      return { ...projects.get(made.id), outcome: "added", note };
    },

    async update(projectId, input) {
      const { projects } = deps.services();
      const project = projects.get(projectId);
      const repository = input.repository ? repositoryAddressOf(input.repository) : null;
      const keys = repository !== null && !input.onMachine && canKey(project, repository);
      const note = keys ? await makeCheckout(project, repository) : null;
      return { ...projects.update(projectId, input), note };
    },

    keyNoticed,

    start() {
      if (unfollow) return;
      unfollow = deps.bus.subscribe((event) => {
        if (!["project.upserted", "task.upserted", "sail.changed", "fleet.changed"].includes(event.type)) return;
        settle ??= setTimeout(() => {
          settle = null;
          look();
        }, SETTLE_MS).unref();
      });
      every = setInterval(look, LOOK_EVERY_MS).unref();
      look();
    },
    stop() {
      unfollow?.();
      unfollow = null;
      if (settle) clearTimeout(settle);
      if (every) clearInterval(every);
      settle = null;
      every = null;
    },
  };
}
