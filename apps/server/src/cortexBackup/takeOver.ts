import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { githubRepositoryOf } from "@repo/contracts";
import type { ServerStore } from "../boards/store.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { KEY_IN_USE, NEXT_KEY } from "../integrations/backup/githubKeys.ts";
import { childEnvironment, GIT_LOCATION_VARS } from "../integrations/childEnv.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import {
  BOARD_SECRETS_SALT,
  createSealedStore,
  createServerSecretsService,
  type SecretsService,
} from "../services/access/secrets.ts";
import { CLONE_FOLDER, patchBackupState, readBackupState, SAVED_BY_FILE, type BackupState } from "./state.ts";

// Before there was one backup for all of Cortex, each board had its own: a repository, a key and a clone. The first start
// on this version makes the first board's the server's, or the first there is when that one has none, and stops the
// others (docs/features/backup.md#from-a-backup-of-each-board). What they left on GitHub stays there.

/** In the server's settings: set once no board has a backup of its own any more. */
const TAKEN_KEY = "boardBackupsTaken";
/** What a board's backup kept in its own settings. */
const OLD_SETTINGS = ["backupEnabled", "backupDir", "backupRemote", "backupIntervalMinutes"] as const;
/** In the data dir: the clones of boards whose last backups never got to GitHub, by the board's id. */
export const UNPUSHED_FOLDER = "unpushed-backups";

interface BoardFiles {
  id: string;
  first: boolean;
  name: string;
  dbPath: string;
  /** Where it kept its clone. */
  clone: string;
}

/** What one board has of a backup of its own. */
interface OwnBackup {
  board: BoardFiles;
  db: Db;
  secrets: SecretsService;
  /** `owner/name`, while it was connected. */
  repository: string | null;
  /** The folder it was given there. */
  folder: string | null;
}

/**
 * Safe to stop at any point: the server has the key before it says so, and a board loses its own only once the server's
 * can be read. A key that can't be read, as the cookie secret changed, stays where it is for the next start to try, and so
 * does all of a board that can't be.
 */
export function takeOverBackups(
  store: ServerStore,
  boards: readonly BoardFiles[],
  deps: { homeDir: string; cookieSecret: string | null; now: () => Date; log: Logger },
): void {
  if (store.settings.get(TAKEN_KEY) === true) return;
  const { log, now } = deps;
  const server = createServerSecretsService({ server: store, now }, deps.cookieSecret);
  let left = false;
  const own: OwnBackup[] = [];
  try {
    for (const board of boards) {
      // Opening a database makes one: a board whose file is missing has to stay without, and say so.
      if (!existsSync(board.dbPath)) continue;
      try {
        own.push(read(board, deps));
      } catch (error) {
        left = true;
        log.warn(`[backup] couldn't look for the backup ${board.name} had of its own: ${messageOf(error)}`);
      }
    }
    const connected = own.filter((backup) => backup.repository);
    const chosen = connected.find(({ board }) => board.first) ?? connected[0];
    if (chosen && !readBackupState(store)) {
      copyKey(chosen.secrets, server);
      patchBackupState(store, {
        repository: chosen.repository,
        folders: Object.fromEntries(
          connected.flatMap(({ board, folder, repository }) =>
            folder && repository === chosen.repository ? [[board.id, folder]] : [],
          ),
        ),
        takenFrom: chosen.board.id,
      });
      logInfo(
        log,
        "backup",
        `every board is backed up to ${chosen.repository} from now on, as ${chosen.board.name} was`,
      );
    }
    const state = readBackupState(store);
    for (const backup of own) {
      try {
        left = settle(backup, state, server, deps) || left;
      } catch (error) {
        // One board's disk doesn't keep Cortex from starting.
        left = true;
        log.warn(`[backup] couldn't stop the backup ${backup.board.name} had of its own: ${messageOf(error)}`);
      }
    }
    if (!left) store.write(() => store.settings.set(TAKEN_KEY, true));
  } finally {
    for (const { db } of own) db.close();
  }
}

/** Ends one board's own backup, giving the server what it takes over of it. Whether a key stays for the next start. */
function settle(
  { db, board, secrets, repository, folder }: OwnBackup,
  state: BackupState | null,
  server: SecretsService,
  { homeDir, log }: { homeDir: string; log: Logger },
): boolean {
  const connected = state?.repository ?? null;
  // Its settings are gone already where only its key was left, and the owner may have connected another one since.
  const taken = connected !== null && board.id === state?.takenFrom && (repository ?? connected) === connected;
  if (repository && repository !== connected) {
    log.warn(`[backup] ${board.name} isn't backed up to ${repository} any more; its backups there stay`);
  }
  const clone = join(homeDir, CLONE_FOLDER);
  if (existsSync(join(board.clone, ".git"))) {
    if (taken && !existsSync(clone)) {
      if (board.first && folder) writeFileSync(join(board.clone, SAVED_BY_FILE), folder);
      renameSync(board.clone, clone);
    } else if (allPushed(board.clone)) rmSync(board.clone, { recursive: true, force: true, maxRetries: 3 });
    else {
      const kept = join(homeDir, UNPUSHED_FOLDER, board.id);
      mkdirSync(dirname(kept), { recursive: true });
      renameSync(board.clone, kept);
      log.warn(`[backup] ${board.name} may have backups that never got to GitHub: they are kept in ${kept}`);
    }
  }
  let keyStays = false;
  if (taken && server.get(KEY_IN_USE).state === "none" && !copyKey(secrets, server)) {
    keyStays = secrets.get(KEY_IN_USE).state === "unreadable";
    if (keyStays) log.warn(`[backup] the key for ${connected} can't be read: replace it in Settings`);
  }
  transaction(db, () => {
    const { settings, secrets: rows } = createRepos(db);
    for (const key of OLD_SETTINGS) settings.delete(key);
    rows.remove(NEXT_KEY);
    if (!keyStays) rows.remove(KEY_IN_USE);
  });
  return keyStays;
}

/**
 * Whether GitHub has every commit of a clone, as of its last fetch or push: a backup made offline, or kept on a branch as it
 * couldn't be pushed, is nowhere else. Where git can't say, it isn't known to have them.
 */
function allPushed(clone: string): boolean {
  const env = childEnvironment({ GIT_TERMINAL_PROMPT: "0" });
  for (const key of GIT_LOCATION_VARS) delete env[key];
  const { status, stdout } = spawnSync("git", ["rev-list", "--count", "--branches", "--not", "--remotes"], {
    cwd: clone,
    env,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return status === 0 && stdout.trim() === "0";
}

function read(board: BoardFiles, { cookieSecret, now }: { cookieSecret: string | null; now: () => Date }): OwnBackup {
  const db = openDatabase(board.dbPath);
  try {
    const { settings, secrets } = createRepos(db);
    const [enabled, , remote] = OLD_SETTINGS.map((key) => settings.get(key));
    const found = enabled === true ? githubRepositoryOf(typeof remote === "string" ? remote : "") : null;
    const name = settings.get("machineName");
    return {
      board,
      db,
      secrets: createSealedStore(
        { repo: secrets, write: (fn) => transaction(db, fn), now },
        cookieSecret,
        BOARD_SECRETS_SALT,
      ),
      repository: found && secrets.get(KEY_IN_USE) !== null ? `${found.owner}/${found.repo}` : null,
      folder: typeof name === "string" ? name : null,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Seals a board's key again as the server's. Whether the server can read it now. */
function copyKey(secrets: SecretsService, server: SecretsService): boolean {
  const key = secrets.get(KEY_IN_USE);
  if (key.state !== "ok") return false;
  server.set(KEY_IN_USE, key.value);
  const kept = server.get(KEY_IN_USE);
  return kept.state === "ok" && kept.value === key.value;
}
