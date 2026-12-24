import { parseGitHubRepository, type GitHubRepository } from "./brand.ts";
import { MovedAway } from "./moves/projectMoves.ts";
import { z } from "zod";

// A backup is the board's tables written out as JSON, one file per task, so it diffs well in git. Rows keep the
// database's own column names: a dump is restored into a database migrated to the dump's schema version, so the
// columns always line up, and a newer server migrates the rows forward afterwards (see docs/features/backup.md).

/** Bumped when the layout of the dump (files, keys) changes, not when the schema does. */
export const BACKUP_FORMAT_VERSION = 1;

// The git backup repo holds one folder per board (docs/features/backup.md#the-repository):
//
//   backup.json        BackupRepoIndex: marks the repo as ours and versions this layout
//   main/              one board's dump, in the folder layout above (manifest.json, tasks/, ...)
//   personal/
//
// Several servers can share one: each writes only its own boards' folders, and backup.json holds nothing of any, so two
// that push to it conflict only when both give a new board the same free name before either has the other's. Whose folder is whose is in each folder's manifest (instanceId). A flat repo (a dump at
// the root, from before folders) is moved into a folder by the next backup.

/** Bumped when the repo layout (backup.json, the boards' folders) changes. */
export const BACKUP_REPO_FORMAT_VERSION = 1;

/** `backup.json` at the root of a git backup repo. Nothing in it is of one board: see the layout above. */
export const BackupRepoIndex = z.object({
  /** The product id, so the board never writes into another app's repo. */
  app: z.string(),
  /** BACKUP_REPO_FORMAT_VERSION of the version that wrote the layout. */
  repoFormat: z.number().int(),
});
export type BackupRepoIndex = z.infer<typeof BackupRepoIndex>;

/** Longest machine name: it can be a folder name in the repo. */
export const MACHINE_NAME_MAX = 64;
/**
 * Folders a flat dump has at its root, so a machine folder can't be mistaken for part of one (its files, and
 * backup.json, all end in ".json", which no name may), plus the device names Windows can't use as a folder name,
 * with or without an extension.
 */
const RESERVED_MACHINE_NAMES = new Set(["tasks", "events", "attachments"]);
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * A machine's name, and what a folder in the backup repo can be called: letters, digits, ".", "_" and "-", starting with a letter
 * or digit (so it can't be ".git"), and none of the names below, so it is a valid folder name on every OS.
 */
export const MachineName = z
  .string()
  .trim()
  .min(1, "Give the machine a name")
  .max(MACHINE_NAME_MAX, `At most ${MACHINE_NAME_MAX} characters`)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Use letters, digits, '.', '_' or '-', starting with a letter or digit")
  .refine(
    (name) => !RESERVED_MACHINE_NAMES.has(name.toLowerCase()) && !/\.json$/i.test(name),
    "That name is used by the backup itself",
  )
  // Windows drops a trailing dot, and can't make a folder named after a device: the repo couldn't be checked out.
  .refine((name) => !name.endsWith(".") && !WINDOWS_DEVICE_NAME.test(name), "Windows can't use that as a folder name");

/** The default machine name from a host name: invalid characters become "-", and an unusable name "machine". */
export function machineNameFrom(hostname: string): string {
  const name = hostname
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, MACHINE_NAME_MAX)
    .replace(/\.+$/, "");
  return MachineName.safeParse(name).success ? name : "machine";
}

/** A board's name as part of a folder's: "Café & Co." is `cafe-co`, and one with no letter of ours is empty. */
const slugOf = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** The default machine name of a board beside the server's first one, whose name is `base`: `laptop-personal`. */
export function boardMachineName(base: string, board: { id: string; name: string }): string {
  const ending = `-${slugOf(board.name) || board.id}`.slice(0, MACHINE_NAME_MAX / 2).replace(/-$/, "");
  return machineNameFrom(`${base.slice(0, MACHINE_NAME_MAX - ending.length)}${ending}`);
}

/**
 * What a new board's folder in the backup repo is called: its name, and with a number behind it when `taken` has that,
 * ignoring case as Windows and macOS do.
 */
export function backupFolderName(board: { id: string; name: string }, taken: Iterable<string>): string {
  const used = new Set([...taken].map((name) => name.toLowerCase()));
  // Room for the number.
  const slug = slugOf(board.name)
    .slice(0, MACHINE_NAME_MAX - 6)
    .replace(/-$/, "");
  const base = [slug, `board-${slug}`].find((name) => slug && MachineName.safeParse(name).success) ?? board.id;
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) if (!used.has(`${base}-${n}`.toLowerCase())) return `${base}-${n}`;
}

/** One table row as stored: column name to value. */
export const BackupRow = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
export type BackupRow = z.infer<typeof BackupRow>;

export const BackupManifest = z.object({
  format: z.number().int(),
  /** The product id, so a restore can tell its dumps from anything else. */
  app: z.string(),
  appVersion: z.string(),
  /** The last migration applied to the dumped database, e.g. "007_suggested_model.sql". */
  schemaVersion: z.string(),
  /** Rows per table, checked after a restore. */
  counts: z.record(z.string(), z.number().int().min(0)),
  /**
   * The board that wrote this dump into a backup repo, which owns its folder. Absent from dumps taken by hand and from
   * backups made before folders.
   */
  instanceId: z.string().optional(),
  /** The computer it was on (before one backup for every board, the folder's name). Absent like instanceId. */
  machineName: z.string().optional(),
  /** What a list of the repo's boards shows of it. Absent from backups made before one backup for every board. */
  board: z
    .object({
      name: z.string(),
      color: z.number(),
      archived: z.boolean(),
      /** The tasks on it, without those in its trash. */
      tasks: z.number().int().min(0),
    })
    .optional()
    .catch(undefined),
});
export type BackupManifest = z.infer<typeof BackupManifest>;

/** Tables whose rows belong to one task, in the order they are inserted. */
export const TASK_BUNDLE_TABLES = [
  "plan_phases",
  "plan_steps",
  "task_links",
  "task_attachments",
  "task_labels",
  "task_reviews",
  "review_findings",
  "attention_dismissals",
] as const;

/** A task and the rows that belong to it: one file per task. Its events are kept apart, by month. */
export const TaskBundle = z.object({
  task: BackupRow,
  plan_phases: z.array(BackupRow),
  plan_steps: z.array(BackupRow),
  task_links: z.array(BackupRow),
  /** Pasted images: the rows; the files are beside the JSON, in `attachments/`. Absent before attachments existed. */
  task_attachments: z.array(BackupRow).default([]),
  task_labels: z.array(BackupRow),
  task_reviews: z.array(BackupRow),
  review_findings: z.array(BackupRow),
  /** Attention flags the user dismissed. Absent before flags could be dismissed. */
  attention_dismissals: z.array(BackupRow).default([]),
});
export type TaskBundle = z.infer<typeof TaskBundle>;

/** The whole board in memory: what a folder dump holds, and the single-file form as is. */
export const BoardDump = z.object({
  manifest: BackupManifest,
  settings: z.array(BackupRow),
  projects: z.array(BackupRow),
  label_colors: z.array(BackupRow),
  counters: z.array(BackupRow),
  /** Task templates, which boards had until migration 110: only an older dump has any, to migrate its rules with. */
  task_templates: z.array(BackupRow).default([]),
  /** Blocks / blocked-by pairs. Backups from before relations existed have none. */
  task_relations: z.array(BackupRow).default([]),
  /** Sail switches and config per scope. Dumps taken before Sail have none. */
  sail_settings: z.array(BackupRow).default([]),
  /** Recurring-task rules. Dumps taken before Recurring tasks have none. */
  sail_recurring: z.array(BackupRow).default([]),
  /** Custom automations. Dumps taken before them have none. */
  sail_custom: z.array(BackupRow).default([]),
  /** The board's own skills, the user's and automations' (built-ins are the app's). Dumps from before have none. */
  skills: z.array(BackupRow).default([]),
  /** Suggested changes to prompts and skills. Dumps taken before them have none. */
  suggestions: z.array(BackupRow).default([]),
  /** Tasks this board took over from another machine's backup, while that could be done. Kept as they were. */
  task_transfers: z.array(BackupRow).default([]),
  /** Other boards' moves of this board's tasks it acted on, while they could be made. */
  applied_transfers: z.array(BackupRow).default([]),
  /** Projects this board sent to or took from another board of its server, and where each task that left went. Dumps from before project moves have none. */
  project_moves: z.array(BackupRow).default([]),
  moved_tasks: z.array(BackupRow).default([]),
  tasks: z.array(TaskBundle),
  logbook_entries: z.array(BackupRow),
  /**
   * Token usage read from agent sessions, with the cursors that say how far each file was read and the sessions behind
   * T3 threads. Kept because the session files don't last; restored together so a later read doesn't count it again.
   * Dumps taken before token tracking have none.
   */
  session_usage: z.array(BackupRow).default([]),
  session_usage_cursor: z.array(BackupRow).default([]),
  session_usage_thread: z.array(BackupRow).default([]),
});
export type BoardDump = z.infer<typeof BoardDump>;

/** How the backup to GitHub is doing. Times are ISO strings; null means never. */
export const BackupStatus = z.object({
  running: z.boolean(),
  /** When a run last ended, since the server started. */
  lastRunAt: z.string().nullable(),
  /** When one last ended with nothing wrong, whether or not there was anything new to push. */
  lastSuccessAt: z.string().nullable(),
  /** Set when the last run failed or couldn't push; cleared by the next clean run. */
  lastError: z.string().nullable(),
  /** The first run that failed since the last good one; null while all is well. */
  failingSince: z.string().nullable(),
});
export type BackupStatus = z.infer<typeof BackupStatus>;

/** A board a backup had to leave out: the others are backed up, and its last backup stays. */
export const UnreadBoard = z.object({
  id: z.string(),
  name: z.string(),
  since: z.string(),
  error: z.string(),
  /** Whether an earlier backup has it. */
  saved: z.boolean(),
});
export type UnreadBoard = z.infer<typeof UnreadBoard>;

/** How one of a cloud server's copies in its bucket is doing. Times are ISO strings; null means never. */
const BucketCopy = z.object({
  lastCopiedAt: z.string().nullable(),
  /** Why the latest of it isn't in the bucket; null when all is well. */
  error: z.string().nullable(),
});

/**
 * The bucket a cloud server copies itself to as it changes (docs/features/cortex.md#how-the-backups-are-doing), with every
 * board's images in one count.
 */
export const BucketStatus = z.object({
  name: z.string(),
  /** Litestream's copy. `lastCopiedAt` is when the last change got there, which is long ago on a quiet board. */
  database: BucketCopy.extend({
    /** How many boards aren't known to have a copy: their first is on its way, or they can't be opened to look. */
    waiting: z.number().int(),
  }),
  images: BucketCopy.extend({
    copied: z.number().int(),
    /** Not in the bucket yet. */
    waiting: z.number().int(),
    /** On the board without a file on the server: still to come from the bucket, or lost. */
    missing: z.number().int(),
  }),
});
export type BucketStatus = z.infer<typeof BucketStatus>;

// Cortex's backup to a repository its owner makes on GitHub (docs/features/backup.md#connecting-a-repository). It signs in
// with a deploy key it makes itself: the owner pastes the public half into the repository once.

/** The GitHub repository in what someone pastes: any address of it, of a page in it, or `owner/name`. */
export function githubRepositoryOf(text: string): GitHubRepository | null {
  const value = text.trim();
  const page = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(?:[/?#].*)?$/i.exec(value);
  const short = /^([\w-]+)\/([\w.-]+)$/.exec(value);
  const found = page
    ? { owner: page[1]!, repo: page[2]!.replace(/\.git$/i, "") }
    : short
      ? { owner: short[1]!, repo: short[2]!.replace(/\.git$/i, "") }
      : parseGitHubRepository(value);
  // Each becomes part of an address, where these mean a folder.
  return found && ![found.owner, found.repo].some((part) => part === "" || part === "." || part === "..")
    ? found
    : null;
}

const BackupRepository = z
  .string()
  .max(300)
  .refine((text) => githubRepositoryOf(text) !== null, "Paste the address of a repository on GitHub");

/** Why a backup to GitHub failed, in a sentence: what GitHub or the network said in words, else git's own. */
export function backupFailure(error: string): string {
  switch (deployKeyFailure(error)) {
    case "key_missing":
      return "GitHub refused the key: it was deleted there.";
    case "read_only":
      return "The key can't write to the repository.";
    case "not_found":
      return "GitHub doesn't open the repository to this key. It may have been deleted or renamed.";
    case "error":
      break;
  }
  if (
    /could ?n.?t resolve host|could not resolve|unreachable|timed out|connection (?:refused|reset|closed)/i.test(error)
  )
    return "GitHub can't be reached.";
  const said = error.trim();
  return said
    ? `${said.charAt(0).toUpperCase()}${said.slice(1)}${/[.!?]$/.test(said) ? "" : "."}`
    : "It didn't say why.";
}

/**
 * How Cortex's backups are doing (`Backups`), and under it everything that sets them up and restores from them. Only for
 * who can manage Cortex.
 */
export const BACKUPS_PATH = "/api/backup";

/** `POST /api/backup/key`: makes the key for a repository, or gives the one made for it and not used yet. */
export const DeployKeyInput = z.object({ repository: BackupRepository });
export type DeployKeyInput = z.infer<typeof DeployKeyInput>;

export const DeployKey = z.object({
  /** `owner/name`. */
  repository: z.string(),
  /** The line to paste into the repository's deploy keys. */
  publicKey: z.string(),
  /** Where it is pasted. */
  keysUrl: z.string(),
});
export type DeployKey = z.infer<typeof DeployKey>;

/** `POST /api/backup/check`: whether the key made last opens its repository, and what that holds. */
export const DeployKeyCheck = z.object({
  /**
   * ready: the server can push. key_missing: GitHub doesn't know the key. read_only: it was added without write access.
   * not_found: GitHub knows the key, but not for this repository. error: anything else, such as being offline.
   */
  status: z.enum(["ready", "key_missing", "read_only", "not_found", "error"]),
  /** git's own message when it isn't ready. */
  message: z.string().nullable(),
  /** What the repository holds: nothing yet, a backup of ours, or something else the board won't write into. */
  content: z.enum(["empty", "backup", "other"]).nullable(),
  /** Whether anybody can read the repository; null when GitHub couldn't be asked. */
  public: z.boolean().nullable(),
});
export type DeployKeyCheck = z.infer<typeof DeployKeyCheck>;

/** What the owner of a repository that may not be private is told, and goes on with: that it is, or that nobody can tell. */
export const OpenRepository = z.enum(["public", "unknown"]);
export type OpenRepository = z.infer<typeof OpenRepository>;

/**
 * `POST /api/backup/connect`: backs up with the key made last from now on. Nothing goes to a repository that anybody can
 * read, or that GitHub doesn't say is private, unless its owner was told so and goes on.
 */
export const ConnectBackupInput = z.object({
  /** The key its owner was shown, which is for one repository: another one made since isn't what they agreed to. */
  publicKey: z.string().min(1),
  /** What they were told and go on with. */
  evenIf: OpenRepository.nullable().default(null),
});
export type ConnectBackupInput = z.infer<typeof ConnectBackupInput>;

/** `POST /api/backup/run`: backs up now. `evenIf` is the owner's answer to a backup that is `held`. */
export const RunBackupInput = z.object({ evenIf: OpenRepository.nullable().default(null) });

/** What the owner of a repository has to agree to before anything goes there; null when it is private. */
export const openTo = (isPublic: boolean | null): OpenRepository | null =>
  isPublic === null ? "unknown" : isPublic ? "public" : null;

/** Whether what its owner agreed to covers how the repository turns out to be. */
export const agreedTo = (evenIf: OpenRepository | null, isPublic: boolean | null): boolean => {
  const open = openTo(isPublic);
  return open === null || open === evenIf || evenIf === "public";
};

/** Sorts what GitHub says to a key that can't push into what its owner has to do. */
export function deployKeyFailure(message: string): Exclude<DeployKeyCheck["status"], "ready"> {
  if (/marked as read.only/i.test(message)) return "read_only";
  if (/repository not found/i.test(message)) return "not_found";
  if (/permission denied \(publickey/i.test(message)) return "key_missing";
  return "error";
}

/**
 * `GET /api/backup`: Cortex's backups. `POST /api/backup/connect` backs up to the checked repository from now on, starting
 * with one backup, and `DELETE /api/backup/repository` stops it.
 */
export const Backups = z.object({
  /** Null without a bucket, which is set where the server is hosted. */
  bucket: BucketStatus.nullable(),
  /** Null until a repository is connected. */
  repository: z
    .object({
      /** `owner/name`. */
      name: z.string(),
      url: z.string(),
      keysUrl: z.string(),
      /** False when the key was sealed with another cookie secret: the backup stops until it is replaced. */
      keyReadable: z.boolean(),
      public: z.boolean().nullable(),
      /**
       * Why nothing is sent there: it became the backup of every board at the update, isn't known to be private, and its
       * owner hasn't gone on with that yet (`RunBackupInput`). Null when backups go on.
       */
      held: OpenRepository.nullable(),
    })
    .nullable(),
  status: BackupStatus,
  /** The boards the last run couldn't read. */
  unread: z.array(UnreadBoard),
  /** How many boards are backed up: archived ones too. Without a repository, those the bucket copies. */
  boards: z.number().int(),
  /** How many the next backup saves for the first time. */
  waiting: z.number().int(),
  /**
   * Whether the only board here is the empty one Cortex started with. Boards brought back can take its place, and their
   * settings that of Cortex's own, which may be set by then (`BringBackInput.replaceStarter`).
   */
  starter: z.boolean(),
});
export type Backups = z.infer<typeof Backups>;

/** A board in the backup repo, as it was last saved (`GET /api/backup/boards`). */
export const BackedUpBoard = z.object({
  folder: z.string(),
  /** Its name when it was saved; a backup from before that was kept goes by its folder's. */
  name: z.string(),
  color: z.number(),
  tasks: z.number().int(),
  /** When a backup last changed it, as of the clone's last pull. */
  savedAt: z.string().nullable(),
  /** The computer that saved it. */
  savedBy: z.string().nullable(),
  /** The board on Cortex it is a backup of; null when that was deleted, is on another server or can't be opened. */
  boardId: z.string().nullable(),
  /** Whether it is archived, so read-only: the board here, or, for one that isn't, as it was saved and comes back. */
  archived: z.boolean(),
  /** The board on Cortex that was made from it, while that is here. */
  broughtBackAs: z.string().nullable(),
});
export type BackedUpBoard = z.infer<typeof BackedUpBoard>;

/** A backup of one board: a commit that touched its folder (`GET /api/backup/history`). */
export const BackupCommit = z.object({
  commit: z.string(),
  shortCommit: z.string(),
  committedAt: z.string(),
  subject: z.string(),
});
export type BackupCommit = z.infer<typeof BackupCommit>;

/** `GET /api/backup/history`: a board's backups, newest first, a page at a time (`before`: the last one of the page before). */
export const BackupHistory = z.object({
  commits: z.array(BackupCommit),
  /** Whether there are earlier ones. */
  more: z.boolean(),
});
export type BackupHistory = z.infer<typeof BackupHistory>;

/** A task's number in a backup: `42`, or `"E7"` for one a connected machine numbered (see `taskNumberValue`). */
export const BackupTaskNumber = z.union([z.number().int().positive(), z.string().regex(/^[A-Z][A-Z0-9]{0,2}\d+$/)]);
export type BackupTaskNumber = z.infer<typeof BackupTaskNumber>;

/** A task in a backup that the board doesn't have, or only in its trash (`missing`), or has with other contents (`changed`). */
export const BackupDiffTask = z.object({
  /**
   * Its number in the backup, which a restore takes unless another task holds it by now: `42`, or `"E7"` for one a
   * connected machine numbered, so the two are never taken for each other.
   */
  number: BackupTaskNumber,
  taskId: z.string(),
  title: z.string(),
  status: z.string(),
  kind: z.string(),
  projectName: z.string().nullable(),
  /**
   * A task can only come back into a project that is on the board, or one the backup has that comes back with it: not
   * one whose repository another project here has.
   */
  projectOnBoard: z.boolean(),
  change: z.enum(["missing", "changed"]),
  /**
   * Missing because it moved with its project to another board of this server since the backup: it is restored there,
   * not here. Absent from servers before project moves.
   */
  movedAway: MovedAway.nullable().optional(),
});
export type BackupDiffTask = z.infer<typeof BackupDiffTask>;

/** Which backup of which board: a commit of the backup repo (default the latest) and a board's folder in it. */
export const BackupSource = z.object({
  folder: z.string().min(1),
  commit: z.string().min(1).optional(),
});
export type BackupSource = z.infer<typeof BackupSource>;

/** How a commit's backup of a board differs from that board now (`GET /api/backup/diff`). */
export const BackupDiff = z.object({
  commit: z.string(),
  /** Tasks in the backup and on the board, missing ones and changed ones. */
  counts: z.object({ backup: z.number(), board: z.number(), missing: z.number(), changed: z.number() }),
  tasks: z.array(BackupDiffTask),
});
export type BackupDiff = z.infer<typeof BackupDiff>;

/** Replaces those tasks on the board the folder is a backup of, or brings them back to it. */
export const RestoreTasksInput = BackupSource.extend({ numbers: z.array(BackupTaskNumber).min(1) });
export type RestoreTasksInput = z.infer<typeof RestoreTasksInput>;

export const RestoreTasksResult = z.object({
  results: z.array(
    z.object({
      /** The task's number in the backup. */
      number: BackupTaskNumber,
      ok: z.boolean(),
      /** Its number on the board, when it restored. */
      boardNumber: BackupTaskNumber.nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type RestoreTasksResult = z.infer<typeof RestoreTasksResult>;

/**
 * Whether boards that come take the place of the untouched starter board, and their settings that of Cortex's: only when
 * the window said so (`Backups.starter`). Otherwise they come beside it, and what is set in Cortex stays.
 */
const ReplaceStarter = z.object({ replaceStarter: z.boolean().default(false) });

/** `POST /api/backup/restore-board`: the whole board as it was. One that isn't on Cortex is added as a board. */
export const RestoreBoardInput = BackupSource.extend(ReplaceStarter.shape);
export type RestoreBoardInput = z.infer<typeof RestoreBoardInput>;

export const RestoreBoardResult = z.object({
  board: z.object({ id: z.string(), name: z.string() }),
  /** Whether it was added, rather than put in place of the board that is here. */
  added: z.boolean(),
  /** The copy of the board as it was before the restore, beside the database; null for one that was added. */
  safetyCopy: z.string().nullable(),
});
export type RestoreBoardResult = z.infer<typeof RestoreBoardResult>;

/** `POST /api/backup/bring-back`: adds each as a board of its own, as it was last saved. All of them, or none. */
export const BringBackInput = ReplaceStarter.extend({ folders: z.array(z.string().min(1)).min(1).max(100) });
export type BringBackInput = z.infer<typeof BringBackInput>;

export const BringBackResult = z.object({ boards: z.array(z.object({ id: z.string(), name: z.string() })) });
export type BringBackResult = z.infer<typeof BringBackResult>;
