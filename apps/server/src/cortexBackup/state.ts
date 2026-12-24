import { OpenRepository } from "@repo/contracts";
import { z } from "zod";
import type { ServerStore } from "../boards/store.ts";

// What Cortex keeps of its backup between runs, in the settings of `server.sqlite`, so it comes along when the server
// moves. Its key is beside it, in the server's secrets.

/** The clone's folder in the data dir. */
export const CLONE_FOLDER = "git-backup";
/** In the clone, where git doesn't see it: what this computer is called in the backups it saves. */
export const SAVED_BY_FILE = ".git/saved-by";
/** Beside it: which clone it is (`cloneId`). */
export const CLONE_ID_FILE = ".git/clone-id";

const BACKUP_KEY = "backup";

const BackupState = z.object({
  /** `owner/name` on GitHub; null while none is connected. */
  repository: z.string().nullable().default(null),
  lastSuccessAt: z.string().nullable().default(null),
  /** The first run that failed since, and what the latest one said. */
  failing: z.object({ since: z.string(), error: z.string() }).nullable().default(null),
  /** The boards the last run couldn't read, by id. */
  unread: z.record(z.string(), z.object({ since: z.string(), error: z.string() })).default({}),
  /**
   * The folder each board has on GitHub, by id: only what a push got there. The folder's own manifest says whose it is; this
   * says which of two.
   */
  folders: z.record(z.string(), z.string()).default({}),
  /** The folders of boards that aren't known to be on GitHub, by id: in commits of the clone no push has got there yet. */
  unpushed: z.record(z.string(), z.string()).default({}),
  /** Each board's `instanceId`, by id: what a manifest says of its owner, kept for when the board itself can't. */
  instances: z.record(z.string(), z.string()).default({}),
  /**
   * The clone last backed up from. A server that moved away and back finds the clone it left behind, which is of an earlier
   * time, or of another repository. Null until a run has named one.
   */
  cloneId: z.string().nullable().default(null),
  /** The boards made from a folder of a repository, by `owner/name/folder`. */
  broughtBack: z.record(z.string(), z.string()).default({}),
  /** The board whose own backup became this one, as the server was updated (takeOver.ts). */
  takenFrom: z.string().nullable().default(null),
  /**
   * Set while its owner never agreed to that repository for every board: nothing goes there unless it is private, or they go
   * on (`evenIf`) with what they are asked (`asks`, null until GitHub was, and once they answered). Gone once it is private or a backup got there.
   */
  toConfirm: z.object({ asks: OpenRepository.nullable(), evenIf: OpenRepository.nullable() }).nullable().default(null),
});
export type BackupState = z.infer<typeof BackupState>;

/** What is kept of a backup that never was: reading it writes nothing, as `takeOverBackups` goes by whether there is any. */
export const NO_BACKUP: BackupState = BackupState.parse({});

/** Null while there never was one. */
export const readBackupState = (store: Pick<ServerStore, "settings">): BackupState | null =>
  BackupState.safeParse(store.settings.get(BACKUP_KEY)).data ?? null;

/** Changes what is kept as it is now: a run that ends doesn't undo what the owner did meanwhile. */
export function patchBackupState(
  store: Pick<ServerStore, "settings" | "write">,
  patch: Partial<BackupState>,
): BackupState {
  return store.write(() => {
    const next = BackupState.parse({ ...readBackupState(store), ...patch });
    store.settings.set(BACKUP_KEY, next);
    return next;
  });
}
