import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BackupManifest,
  BoardName,
  LabelHue,
  nextHue,
  repositoryAddressOf,
  type BackedUpBoard,
  type BackupDiff,
  type BackupHistory,
  type BackupSource,
  type BoardDump,
  type BringBackInput,
  type BringBackResult,
  type MigrationExtras,
  type Requester,
  type RestoreBoardInput,
  type RestoreBoardResult,
  type RestoreTasksInput,
  type RestoreTasksResult,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { ReadableBoard } from "../boards/types.ts";
import { AppError } from "../errors.ts";
import type { BackupClone } from "../integrations/backup/backup.ts";
import { logInfo, type Logger } from "../integrations/util.ts";
import { approvalsFor, type BoardToBring } from "../oldBoards/bring.ts";
import { boardImages } from "../oldBoards/build.ts";
import { fitForCortex, fitMigration } from "../oldBoards/fit.ts";
import { ATTACHMENTS_DIR, MACHINE_INFO_FILE, readDumpDir } from "../services/backup/files.ts";
import { isFlatDump, machineFolders } from "../services/backup/repo.ts";
import { fitsCortex, upgradeMigration } from "../services/backup/restore.ts";
import { patchBackupState, readBackupState } from "./state.ts";

// Bringing back what is in the backup repository (docs/features/backup.md#restoring): tasks, or a whole board as it was at
// any backup, onto the board it is of; and boards that aren't on Cortex, each added as a board of its own.

const NO_EXTRAS: MigrationExtras = { tables: {}, settings: [] };

/**
 * What a yes given earlier was for (ADR 0061). It is looked at again right before the change: whatever would be done
 * instead by then is refused, as the owner wasn't asked about it.
 */
export interface Agreed {
  /** The repository the backup is in, as `owner/name`. */
  repository: string;
  /** The id of the board here that it goes onto; null when it is added as one of its own. */
  onto: string | null;
  /** Whether what every board shares goes back with it, which it does only with the one board there is (ADR 0050). */
  shared: boolean;
}

/** Boards as one commit has them. */
export interface SavedBoards {
  repository: string;
  commit: string;
  boards: Array<Pick<BackedUpBoard, "folder" | "name" | "tasks" | "archived" | "savedAt">>;
}

export interface Restoring {
  /** The boards in the repository, as of the clone's last pull. */
  boards(): Promise<BackedUpBoard[]>;
  /** The backups of the board in a folder, newest first: a page of them, those `before` a commit. */
  history(folder: string, before?: string): Promise<BackupHistory>;
  /** What a backup has of the board in a folder, here or not. */
  inBackup(source: BackupSource): Promise<{ commit: string; tasks: number; archived: boolean }>;
  /** How a backup differs from the board it is of. */
  diff(source: BackupSource): Promise<BackupDiff>;
  /** What restoring the board in a folder would change now, for a yes that comes later. */
  agreeOn(folder: string): Promise<Agreed>;
  /** Boards as they were last saved, or as `commit` has them: what `bringBack` adds. */
  savedBoards(folders: readonly string[], commit?: string): Promise<SavedBoards>;
  /** Puts tasks from a backup back on their board, each on its own; one failing doesn't stop the rest. */
  restoreTasks(input: RestoreTasksInput, actor: string, agreed?: Agreed): Promise<RestoreTasksResult>;
  /** Puts a board back as it was, in place of the one here, or beside the others when it isn't here. */
  restoreBoard(input: RestoreBoardInput, by: Requester, agreed?: Agreed): Promise<RestoreBoardResult>;
  /** Adds boards as they were last saved, or as the commit `agreed` has them: all of them, or none. */
  bringBack(
    input: BringBackInput,
    by: Requester,
    agreed?: Pick<SavedBoards, "repository" | "commit">,
  ): Promise<BringBackResult>;
}

/** A board's dump as a commit has it, with the folder it was read from. */
interface Saved {
  dump: BoardDump;
  path: string;
}

/** A folder's manifest, or null for one that can't be read. */
function manifestIn(path: string): BackupManifest | null {
  try {
    return BackupManifest.safeParse(JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"))).data ?? null;
  } catch {
    return null;
  }
}

/** The addresses of the projects' checkouts, by project id: what a board kept beside its dump before one backup for all. */
function remotesIn(path: string): Record<string, unknown> {
  try {
    const info = JSON.parse(readFileSync(join(path, MACHINE_INFO_FILE), "utf8")) as { remotes?: unknown };
    return info.remotes !== null && typeof info.remotes === "object" ? (info.remotes as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The dump in a folder at this version's schema, with each project's repository filled in where only its checkout named it. */
function readSaved(path: string): Saved {
  const { dump } = upgradeMigration(readDumpDir(path), NO_EXTRAS);
  const remotes = existsSync(join(path, MACHINE_INFO_FILE)) ? remotesIn(path) : {};
  const projects = dump.projects.map((project) => {
    const remote = remotes[String(project.id)];
    return project.repository || typeof remote !== "string"
      ? project
      : { ...project, repository: repositoryAddressOf(remote) };
  });
  return { dump: { ...dump, projects }, path };
}

/** Whether a board on a computer wrote it, before Cortex: only that kept its projects by their folders. */
const fromOldApp = (dump: BoardDump) => dump.projects.some((project) => project.workspace_root);

/** What a list shows of the board in a folder, from its manifest; older ones go by the folder's name. */
function shownOf(folder: string, manifest: BackupManifest | null, colors: readonly number[]) {
  const { name, color, archived, tasks } = manifest?.board ?? {};
  return {
    name: BoardName.safeParse(name).data ?? BoardName.safeParse(folder).data ?? "Board",
    color: LabelHue.safeParse(color).data ?? nextHue(colors),
    archived: archived ?? false,
    tasks: tasks ?? manifest?.counts.tasks ?? 0,
  };
}

export function createRestoring(
  host: BoardHost,
  deps: {
    clone: BackupClone;
    log: Logger;
    now: () => Date;
    /** Makes sure there is a clone to read, and returns the repository it is of. */
    ready: () => Promise<string>;
  },
): Restoring {
  const { store } = host;
  const { clone, log, now } = deps;

  /** The boards on Cortex by the id their folders have in their manifests. */
  const here = () => new Map(host.readable().map((board) => [board.ctx.instanceId, board]));
  const ownerOf = (folder: string) => clone.folders().find((f) => f.folder === folder);
  const boardOf = (folder: string): ReadableBoard | null => here().get(ownerOf(folder)?.instanceId ?? "") ?? null;

  /** The board a folder is of, to change it: here, and not archived. */
  const liveBoard = (folder: string): ReadableBoard => {
    const board = boardOf(folder);
    if (!board) throw new AppError("CONFLICT", "That board isn't on Cortex: bring the whole board back");
    if (board.archived) {
      throw new AppError("CONFLICT", `"${board.name}" is archived. Restore it in Settings, under Boards, first`);
    }
    return board;
  };

  const known = async (folder: string): Promise<string> => {
    const repository = await deps.ready();
    if (!ownerOf(folder)) throw new AppError("NOT_FOUND", `The backup has no folder ${folder}`);
    return repository;
  };

  const inFolderNow = (folder: string): Omit<Agreed, "repository"> => {
    const board = boardOf(folder);
    return { onto: board?.id ?? null, shared: board !== null && host.scope(board.id).onlyBoard() };
  };
  const otherNow = (what: string) =>
    new AppError("CONFLICT", `${what} since this was asked for, so nothing was changed. Ask for it again`);
  const refuseOtherRepository = (agreed: Pick<Agreed, "repository"> | undefined): void => {
    if (agreed && agreed.repository !== readBackupState(store)?.repository) {
      throw otherNow("Another repository was connected for backups");
    }
  };
  /** Refuses what the yes wasn't for. Call it with nothing to wait for between it and the change. */
  const refuseOther = (agreed: Agreed | undefined, folder: string, whole: boolean): void => {
    if (!agreed) return;
    refuseOtherRepository(agreed);
    const { onto, shared } = inFolderNow(folder);
    if (onto !== agreed.onto) {
      throw otherNow(
        onto === null
          ? "The board was deleted"
          : agreed.onto === null
            ? "The board was added to Cortex"
            : "The board was replaced by another",
      );
    }
    if (whole && shared !== agreed.shared) {
      throw otherNow(
        shared
          ? "The other boards were deleted, so Cortex's settings and automations would go back with this one,"
          : "Another board was added, so Cortex's settings and automations would stay as they are,",
      );
    }
  };

  /** Reads a board as a commit has it, under the name its folder had then. One of before the board had it is refused. */
  const withSaved = async <T>(
    { folder, commit = "HEAD" }: BackupSource,
    fn: (saved: Saved, commit: string) => T | Promise<T>,
  ): Promise<T> => {
    await known(folder);
    return clone.withTree(commit, async (tree, sha) => {
      const place = await clone.placeAt(folder, sha);
      if (place === null || !(place ? machineFolders(tree).some((f) => f.folder === place) : isFlatDump(tree))) {
        throw new AppError("NOT_FOUND", `The backup of ${sha.slice(0, 7)} doesn't have ${folder} yet`);
      }
      return fn(readSaved(join(tree, place)), sha);
    });
  };

  const broughtKey = (repository: string, folder: string) => `${repository}/${folder}`;

  const toBring = ({ dump, path }: Saved, folder: string, colors: number[]): BoardToBring => {
    const { name, color, archived } = shownOf(folder, manifestIn(path), colors);
    colors.push(color);
    const imagesFrom = join(path, ATTACHMENTS_DIR);
    return {
      name,
      color,
      archived,
      dump,
      extras: NO_EXTRAS,
      images: boardImages(dump, imagesFrom).images,
      imagesFrom,
      folders: [],
      held: [],
      from: fromOldApp(dump) ? "old-folder" : "cortex",
    };
  };

  const add = async (
    repository: string,
    boards: ReadonlyArray<{ folder: string; board: BoardToBring }>,
    { by, replaceStarter }: { by: Requester; replaceStarter: boolean },
  ): Promise<Array<{ id: string; name: string }>> => {
    if (!host.bringing) throw new AppError("NOT_FOUND", "This server doesn't bring boards in");
    const added = await host.bringing.bringSaved(
      boards.map((b) => b.board),
      { by, replaceStarter },
      (ids) => {
        const broughtBack = Object.fromEntries(
          Object.entries(readBackupState(store)?.broughtBack ?? {}).filter(([, id]) => store.boards.get(id)),
        );
        for (const [i, { folder }] of boards.entries()) broughtBack[broughtKey(repository, folder)] = ids[i]!;
        patchBackupState(store, { broughtBack });
      },
    );
    logInfo(log, "backup", `brought back ${added.map((b) => b.name).join(", ")} from ${repository}`);
    return added;
  };

  return {
    async boards() {
      const repository = await deps.ready();
      const boards = here();
      const broughtBack = readBackupState(store)?.broughtBack ?? {};
      const colors = store.boards.all().map((board) => board.color);
      return Promise.all(
        clone.folders().map(async ({ folder, instanceId, machineName }): Promise<BackedUpBoard> => {
          const saved = shownOf(folder, manifestIn(join(clone.dir, folder)), colors);
          colors.push(saved.color);
          const board = instanceId ? boards.get(instanceId) : undefined;
          const made = broughtBack[broughtKey(repository, folder)];
          const [last] = (await clone.history(folder, { limit: 1 })).commits;
          return {
            folder,
            // The name it has now, for one that is here: that is how the owner knows it.
            name: board?.name ?? saved.name,
            color: (board && store.boards.get(board.id)?.color) ?? saved.color,
            tasks: saved.tasks,
            savedAt: last?.committedAt ?? null,
            savedBy: machineName,
            boardId: board?.id ?? null,
            archived: board?.archived ?? saved.archived,
            broughtBackAs: made && store.boards.get(made) ? made : null,
          };
        }),
      );
    },

    async history(folder, before) {
      await known(folder);
      return clone.history(folder, { before });
    },

    inBackup: (source) =>
      withSaved(source, ({ dump, path }, commit) => {
        const { archived } = shownOf(source.folder, manifestIn(path), []);
        return { commit, tasks: dump.tasks.length, archived };
      }),

    diff: (source) =>
      withSaved(source, ({ dump }, commit) => {
        const board = boardOf(source.folder);
        if (!board) throw new AppError("CONFLICT", "That board isn't on Cortex: bring the whole board back");
        return { commit, ...board.ctx.services.backup.diff(dump) };
      }),

    agreeOn: async (folder) => ({ repository: await known(folder), ...inFolderNow(folder) }),

    async savedBoards(folders, commit = "HEAD") {
      const repository = await deps.ready();
      return clone.withTree(commit, async (tree, sha) => {
        const there = machineFolders(tree);
        const boards = await Promise.all(
          folders.map(async (folder) => {
            if (!there.some((f) => f.folder === folder)) {
              throw new AppError("NOT_FOUND", `The backup has no folder ${folder}`);
            }
            const { name, tasks, archived } = shownOf(folder, manifestIn(join(tree, folder)), []);
            return { folder, name, tasks, archived, savedAt: await clone.savedAt(sha, folder) };
          }),
        );
        return { repository, commit: sha, boards };
      });
    },

    restoreTasks: (input, actor, agreed) =>
      withSaved(input, ({ dump, path }) => {
        host.refuseWhileLeaving("Tasks can't be restored");
        refuseOther(agreed, input.folder, false);
        const { services, integrations } = liveBoard(input.folder).ctx;
        const results = input.numbers.map((number): RestoreTasksResult["results"][number] => {
          try {
            // Picking a changed one is asking for the backup's version.
            const restored = services.backup.restoreTask(dump, number, { force: true, actor, attachmentsFrom: path });
            return { number, ok: true, boardNumber: restored.number, error: null };
          } catch (error) {
            return {
              number,
              ok: false,
              boardNumber: null,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        });
        // Only a whole board's restore is told to everyone (`board.reset`).
        if (results.some((r) => r.ok)) integrations.linkRepair.restored();
        return { results };
      }),

    restoreBoard: ({ replaceStarter, ...source }, by, agreed) =>
      withSaved(source, async (saved) => {
        const { folder } = source;
        const repository = await deps.ready();
        host.refuseWhileLeaving("A board can't be restored");
        refuseOther(agreed, folder, true);
        if (!boardOf(folder)) {
          const colors = store.boards.all().map((b) => b.color);
          const board = toBring(saved, folder, colors);
          const [added] = await add(repository, [{ folder, board }], { by, replaceStarter });
          return { board: added!, added: true, safetyCopy: null };
        }
        const board = liveBoard(folder);
        const { safetyCopy } = board.ctx.services.backup.restoreBoard(fitted(saved.dump, board.name, by, now()), {
          attachmentsFrom: saved.path,
        });
        logInfo(log, "backup", `restored ${board.name}; the board as it was is kept at ${safetyCopy}`);
        return { board: { id: board.id, name: board.name }, added: false, safetyCopy };
      }),

    async bringBack({ folders, replaceStarter }, by, agreed) {
      const repository = await deps.ready();
      // First, as another repository has no such commit.
      refuseOtherRepository(agreed);
      return clone.withTree(agreed?.commit ?? "HEAD", async (tree) => {
        refuseOtherRepository(agreed);
        const there = machineFolders(tree);
        const boardsHere = here();
        const colors = store.boards.all().map((board) => board.color);
        const brought = readBackupState(store)?.broughtBack ?? {};
        const boards = [...new Set(folders)].map((folder) => {
          const from = there.find((f) => f.folder === folder);
          if (!from) throw new AppError("NOT_FOUND", `The backup has no folder ${folder}`);
          const made = store.boards.get(brought[broughtKey(repository, folder)] ?? "");
          const same = boardsHere.get(from.instanceId ?? "")?.name ?? made?.name;
          if (same) throw new AppError("CONFLICT", `"${same}" is on Cortex already`);
          return { folder, board: toBring(readSaved(join(tree, folder)), folder, colors) };
        });
        return { boards: await add(repository, boards, { by, replaceStarter }) };
      });
    },
  };
}

/** A dump to put in place of a board here: one that a board on a computer wrote is fitted for Cortex first. */
function fitted(dump: BoardDump, board: string, by: Requester, at: Date): BoardDump {
  if (fitsCortex(dump)) return dump;
  const time = at.toISOString();
  return fitForCortex(fitMigration(dump, NO_EXTRAS, { board, at: time }).dump, {
    by,
    at: time,
    keepApprovals: approvalsFor({ by, from: "old-folder" }),
  });
}
