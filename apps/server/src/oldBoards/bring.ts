import type { BoardDump, BoardFileSource, BroughtBoard, MigrationExtras, MoveImage, Requester } from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import { AppError } from "../errors.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { combinedProjects, fitForCortex, fitMigration, projectsOfDump } from "./fit.ts";
import { buildBoard } from "./build.ts";
import { assertCloudDump, upgradeMigration } from "../services/backup/restore.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { projectFates } from "./folder.ts";

// Building boards on Cortex from an old data folder or a board file (#410): each as #399's migration built it on arrival,
// with all its history (ADR 0045): projects of one repository combined, machines' numbers made the board's,
// approvals kept, Sail paused. A folder on the computer it came from is set on that computer's runner here, now if that
// runner is one of Cortex's machines and connected, else once it is (`placeWaiting`).

/** A board to build here. */
export interface BoardToBring {
  name: string;
  color: number;
  archived: boolean;
  /** At its own schema, which may be older than this one's. */
  dump: BoardDump;
  extras: MigrationExtras;
  images: readonly MoveImage[];
  imagesFrom: string;
  folders: ReadonlyArray<{ projectId: string; folder: string }>;
  held: readonly string[];
}

/** A folder that waits for a runner of its computer to be one of Cortex's machines. */
export interface WaitingFolder {
  boardId: string;
  projectId: string;
  folder: string;
  /** The installs of the runners of the computer the folder is on. */
  runners: string[];
}

export interface BringDeps {
  by: Requester;
  now: () => Date;
  log: Logger;
  /** The installs of the runners of the computer the boards came from. */
  runners: readonly string[];
  /**
   * Where the boards were: an old board server had no approval gate, so its tasks are approved as they arrive; another
   * Cortex's keep their approvals as they were, a task waiting for the owner included.
   */
  from: BoardFileSource;
  /**
   * Called as each board's folder is made, before it is built or listed, and as one is taken off again: what the caller
   * keeps of a bring under way, so one a stop cut short is undone at the next start (`undoBroken` in service.ts).
   */
  made?: (board: { id: string; name: string }) => void;
  unmade?: (board: { id: string; name: string }) => void;
  /** Tests: stops after the `n`th board (from 0) is on the list, as if the server died there. */
  crash?: (n: number) => void;
}

/**
 * A board from another Cortex: each project's folder there was on one of that server's machines, which this one doesn't
 * know, so it comes with none. Each in a sentence, to choose it again.
 */
const elsewhere = (dump: BoardDump, from: BoardFileSource): string[] =>
  from === "cortex"
    ? dump.projects.flatMap((p) =>
        p.machine_folder
          ? [
              `${String(p.title)}: its folder ${String(p.machine_folder)} was on a machine of the Cortex it came from; choose it again in Projects`,
            ]
          : [],
      )
    : [];

/**
 * How a bring keeps approvals. The file's `from` is only what the file says: it decides nothing on its own. The owner
 * bringing boards in approves them, as #399 did; a file that says it is a Cortex's is held to its approvals, which is
 * stricter. Anyone else brings in only tasks that wait for the owner.
 */
export const approvalsFor = (deps: Pick<BringDeps, "by" | "from">): "approved" | "exactly" | "none" =>
  deps.by.kind !== "owner" ? "none" : deps.from === "cortex" ? "exactly" : "approved";

/** The id of a dump's General project, from its settings. */
const generalOf = (dump: BoardDump): string | null => {
  const row = dump.settings.find((r) => r.key === GENERAL_PROJECT_KEY);
  try {
    return row ? String(JSON.parse(String(row.value_json))) : null;
  } catch {
    return null;
  }
};

/** The machine here a computer's folders are on: the first of its runners that is one of Cortex's machines. */
export const folderMachineOf = (host: BoardHost, runners: readonly string[]): string | null =>
  runners.map((id) => host.store.machines.byInstance(id)?.id).find((id): id is string => Boolean(id)) ?? null;

/**
 * Sets folders on a board here: a project of a repository gets its folder as the checkout on `machineId`, one with none
 * becomes that folder on it. Returns those that couldn't be set now, to wait, and a sentence for each one that can't be
 * set at all.
 */
export async function placeFolders(
  host: BoardHost,
  boardId: string,
  machineId: string | null,
  wanted: ReadonlyArray<{ projectId: string; folder: string }>,
  log: Logger,
): Promise<{ waiting: Array<{ projectId: string; folder: string }>; notes: string[] }> {
  const ctx = host.moving.contextOf(boardId);
  const waiting: Array<{ projectId: string; folder: string }> = [];
  const notes: string[] = [];
  if (!ctx || wanted.length === 0) return { waiting, notes };
  const seen = new Set<string>();
  for (const entry of wanted) {
    if (seen.has(entry.projectId)) continue;
    seen.add(entry.projectId);
    const project = ctx.services.projects.list({ includeArchived: true }).find((p) => p.id === entry.projectId);
    // A project with no repository has its folder already when the machine was known as the board was built.
    if (!project || (!project.repository && project.onMachine)) continue;
    if (!machineId) {
      waiting.push(entry);
      continue;
    }
    try {
      if (project.repository) {
        const check = await ctx.integrations.machineProjects.set(machineId, project.id, entry.folder);
        if (!check.ok)
          notes.push(`${project.title}: ${entry.folder} can't be its checkout: ${check.error ?? "refused"}`);
      } else {
        ctx.services.projects.update(project.id, { onMachine: { machineId, folder: entry.folder } });
      }
    } catch (error) {
      // The runner refused the folder (a worktree, a folder that isn't there): it would refuse again, so it is said
      // once. Anything else, most often a runner not connected or not answered yet, is tried again once it is.
      if (!(error instanceof AppError && error.code === "VALIDATION")) {
        waiting.push(entry);
        logInfo(log, "boards", `a brought folder waits: ${messageOf(error)}`);
      } else {
        notes.push(`${project.title}: ${entry.folder} can't be its folder: ${messageOf(error)}`);
      }
    }
  }
  return { waiting, notes };
}

/** A sentence for a folder that waits. */
export const waitingLine = (title: string, folder: string): string =>
  `${title}: ${folder} is set on this computer's runner once it is one of Cortex's machines and connected`;

/**
 * Builds each board here and puts it on the list, in order. All or nothing: a board that fails takes those built before
 * it off the list again (they are this call's alone), and throws. Returns each board's result and the folders that wait.
 */
export async function bringBoards(
  host: BoardHost,
  boards: readonly BoardToBring[],
  deps: BringDeps,
): Promise<{ boards: BroughtBoard[]; waiting: WaitingFolder[] }> {
  const brought: BroughtBoard[] = [];
  const waiting: WaitingFolder[] = [];
  const made: Array<{ id: string; name: string }> = [];
  const machineId = folderMachineOf(host, deps.runners);
  try {
    for (const board of boards) {
      const at = deps.now().toISOString();
      const upgraded = upgradeMigration(board.dump, board.extras);
      const fates = projectFates(upgraded.dump, generalOf(upgraded.dump));
      const into = combinedProjects(projectsOfDump(upgraded.dump));
      const fitted = fitMigration(upgraded.dump, upgraded.extras, { board: board.name, at });
      // Its projects lose their folders below; two of one repository were combined above.
      assertCloudDump({ ...fitted.dump, projects: fitted.dump.projects.map((p) => ({ ...p, workspace_root: null })) });
      const general = generalOf(fitted.dump);
      const dump = fitForCortex(
        {
          ...fitted.dump,
          // The General project has no folder of its own on Cortex.
          projects: fitted.dump.projects.map((p) => (String(p.id) === general ? { ...p, workspace_root: null } : p)),
        },
        {
          folderMachine: machineId,
          by: deps.by,
          at,
          keepApprovals: approvalsFor(deps),
        },
      );
      const staged = host.moving.stage();
      made.push({ id: staged.id, name: board.name });
      deps.made?.({ id: staged.id, name: board.name });
      try {
        buildBoard(dump, staged, { imagesFrom: board.imagesFrom, images: board.images, extras: fitted.extras });
        host.moving.checkStaged(staged.id);
      } catch (error) {
        host.moving.dropStaged(staged.id);
        throw error;
      }
      const listed = await host.moving.listStaged(staged.id, { name: board.name, color: board.color });
      deps.crash?.(made.length - 1);
      // The folders of combined projects go to the project kept, whose own folder comes first.
      const wanted = [...board.folders]
        .map((f) => ({ ...f, projectId: into.get(f.projectId)?.id ?? f.projectId, own: !into.has(f.projectId) }))
        .sort((a, b) => Number(b.own) - Number(a.own))
        .map(({ projectId, folder }) => ({ projectId, folder }));
      const placed = await placeFolders(host, listed.id, machineId, wanted, deps.log);
      const titles = new Map(fates.map((p) => [p.id, p.title]));
      for (const entry of placed.waiting) waiting.push({ boardId: listed.id, ...entry, runners: [...deps.runners] });
      let archived = false;
      if (board.archived) {
        try {
          await host.archive(listed.id);
          archived = true;
        } catch (error) {
          logInfo(deps.log, "boards", `${listed.name} came from an archived board and runs here: ${messageOf(error)}`);
        }
      }
      const live = upgraded.dump.tasks.filter((b) => b.task.deleted_at == null);
      brought.push({
        id: listed.id,
        name: listed.name,
        path: listed.path,
        archived,
        counts: {
          tasks: live.length,
          projects: upgraded.dump.projects.length,
          images: board.images.length,
          machineNumbered: upgraded.dump.tasks.filter(
            (b) => typeof b.task.number_prefix === "string" && b.task.number_prefix,
          ).length,
          sailRuns: upgraded.extras.tables.sail_runs?.length ?? 0,
          notifications: upgraded.extras.tables.notifications?.length ?? 0,
        },
        projects: fates,
        held: [...board.held],
        folders: [
          ...elsewhere(upgraded.dump, deps.from),
          ...placed.notes,
          ...placed.waiting.map((w) => waitingLine(titles.get(w.projectId) ?? w.projectId, w.folder)),
        ],
      });
      logInfo(deps.log, "boards", `brought the board ${listed.name} here, with its history`);
    }
  } catch (error) {
    if (error instanceof BringCrash) throw error;
    for (const board of made.reverse()) {
      try {
        await undoMade(host, board);
        deps.unmade?.(board);
      } catch (cause) {
        deps.log.warn(`[boards] couldn't take ${board.name} off again: ${messageOf(cause)}`);
      }
    }
    throw error;
  }
  return { boards: brought, waiting };
}

/** Tests: what `crash` throws, which nothing undoes, as nothing would after a real stop. */
export class BringCrash extends Error {}

/**
 * Takes a board this bring made off the list again: archived first, as only an archived board is deleted. One not
 * listed yet is only a folder.
 */
export async function undoMade(host: BoardHost, board: { id: string; name: string }): Promise<void> {
  const record = host.store.boards.get(board.id);
  if (!record) return host.moving.dropStaged(board.id);
  if (record.archivedAt === null) {
    // The last board that runs can't be archived: then it stays, and says so in the log.
    await host.archive(board.id);
  }
  await host.delete(board.id, record.name);
}
