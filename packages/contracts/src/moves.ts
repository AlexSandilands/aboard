import { z } from "zod";
import { BackupRow } from "./backup.ts";
import { BoardId } from "./boards.ts";
import { LabelHue } from "./labels.ts";

// Moving a board between a computer and a Cortex (ADR 0037, docs/features/board-moves.md). The computer starts every
// move and makes every call, as Cortex can't reach it: the owner allows the move on Cortex in a browser, the computer
// trades the answer for a move key, and with it sends the board to Cortex or fetches one from it. The board that leaves
// is archived before anything is copied, and the one that arrives is put on its server's list only once it is whole.

export const MoveDirection = z.enum(["to-cortex", "from-cortex"]);
export type MoveDirection = z.infer<typeof MoveDirection>;

/**
 * - `move`: one board, as ADR 0037 moves it: what is about the server it leaves stays there.
 * - `migration`: every board of an old local board server into a Cortex, once, keeping all their history: Sail's runs,
 *   the inbox, this computer's settings and approvals come too, and machines are pointed at the Cortex
 *   (docs/features/board-moves.md#migrating-into-cortex, #399).
 */
export const MoveKind = z.enum(["move", "migration"]);
export type MoveKind = z.infer<typeof MoveKind>;

/** The most boards one migration carries: one yes covers them all, each with a move and a key of its own. */
export const MIGRATION_MAX_BOARDS = 20;

/** Cortex. GET: the question to the owner. POST: their answer. */
export const MOVE_ALLOW_PATH = "/auth/move";
/** Cortex. POST `MoveKeyExchange`: the code and the secret, for the move key (`MoveKey`). */
export const MOVE_KEY_PATH = "/auth/move/key";
/** Cortex: the move API, with the move key as a bearer token. `/moves/<id>/…` */
export const MOVES_PATH = "/moves";
/** Cortex, open: whether it moves boards, and which schema it reads (`MoveHello`). */
export const MOVE_HELLO_PATH = "/moves/hello";
/** The computer: its moves, for a page of its own. */
export const LOCAL_MOVES_PATH = "/api/moves";
/** The computer: where the owner's browser comes back to with Cortex's answer. */
export const MOVE_ALLOWED_PATH = "/api/moves/allowed";

/** What both sides speak. A Cortex that answers another number is refused, saying which side to update. */
export const MOVE_PROTOCOL = 1;
/** How long a code lasts once the owner said yes: the browser is sent on to the computer at once. */
export const MOVE_CODE_MS = 60_000;
/** How long the key copies for. After that a move that isn't committed is cancelled. */
export const MOVE_COPY_MS = 60 * 60_000;
/** How long the key still finishes or cancels its move, or says where it stands. */
export const MOVE_FINISH_MS = 7 * 24 * 60 * 60_000;
/** The dump travels in pieces of at most this, so a proxy's limit on a body isn't met and a failed one is sent again. */
export const MOVE_PART_BYTES = 4 * 1024 * 1024;
/** The largest dump a move carries. Thousands of tasks are a few MB. */
export const MOVE_MAX_DUMP_BYTES = 256 * 1024 * 1024;
export const MOVE_MAX_PARTS = Math.ceil(MOVE_MAX_DUMP_BYTES / MOVE_PART_BYTES);

const Base64Url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** A move's id, as it goes into paths. */
export const MoveId = z.string().regex(/^[a-z0-9]{16}$/);
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** The query of `GET MOVE_ALLOW_PATH`, and the fields of its form. */
export const MoveAllowRequest = z.object({
  challenge: Base64Url43,
  /** Where the computer's server listens on 127.0.0.1. Only that address is ever sent to. */
  port: z.coerce.number().int().min(1).max(65_535),
  state: Base64Url43,
  computer: z.string().trim().min(1).max(60),
  direction: MoveDirection,
  /** The board on the computer that moves, for a move to Cortex; a migration's boards, by name, one per line. */
  board: z.string().trim().max(1300).default(""),
  /** Whether the old copy is deleted once the new one is checked. */
  deleteOld: z.enum(["0", "1"]).default("0"),
  kind: MoveKind.default("move"),
  /** A migration: how many boards it moves, each a move of its own under this one yes. */
  boards: z.coerce.number().int().min(1).max(MIGRATION_MAX_BOARDS).default(1),
});
export type MoveAllowRequest = z.infer<typeof MoveAllowRequest>;

export const MoveKeyExchange = z.object({ code: z.string().min(1).max(100), secret: Base64Url43 });
export type MoveKeyExchange = z.infer<typeof MoveKeyExchange>;

/** The board a move is about, on the server that answers. */
export const MovedBoard = z.object({ id: BoardId, name: z.string(), color: LabelHue });
export type MovedBoard = z.infer<typeof MovedBoard>;

/** What the owner's yes gives the computer: a key for this one move. */
export const MoveKey = z.object({
  moveId: MoveId,
  key: z.string().min(32).max(100),
  direction: MoveDirection,
  /** Moving from Cortex, the board the owner picked there. */
  board: MovedBoard.nullable(),
  deleteOld: z.boolean(),
  copyUntil: z.string(),
  /** A migration: the moves of its other boards, in order, each with its own key. */
  more: z
    .array(z.object({ moveId: MoveId, key: z.string().min(32).max(100) }))
    .max(MIGRATION_MAX_BOARDS)
    .default([]),
});
export type MoveKey = z.infer<typeof MoveKey>;

/** `GET MOVE_HELLO_PATH`. */
export const MoveHello = z.object({
  protocol: z.number().int(),
  /** The last migration of a board's database there. */
  schemaVersion: z.string(),
});
export type MoveHello = z.infer<typeof MoveHello>;

/** Why a move can't go ahead now. Each names what is in the way, so the owner can deal with it. */
export const BoardMoveRefusalKind = z.enum(["running", "held", "shared-repository", "version", "unreachable"]);
export type BoardMoveRefusalKind = z.infer<typeof BoardMoveRefusalKind>;

export const BoardMoveRefusal = z.object({
  kind: BoardMoveRefusalKind,
  message: z.string(),
  /** What it is about, one line each: tasks, machines, projects. */
  items: z.array(z.string()),
});
export type BoardMoveRefusal = z.infer<typeof BoardMoveRefusal>;

/** An image as a move carries it, by its path in a board's attachments folder: `<task id>/<id>.<extension>`. */
export const MoveImage = z.object({
  path: z.string().regex(/^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,8}$/),
  sha256: Sha256Hex,
  bytes: z.number().int().min(0),
});
export type MoveImage = z.infer<typeof MoveImage>;

/** What a board's copy is made of, so the side that receives it can check it has all of it. */
export const MoveManifest = z.object({
  board: z.object({ name: z.string().trim().min(1).max(60), color: LabelHue }),
  dumpBytes: z.number().int().min(1).max(MOVE_MAX_DUMP_BYTES),
  dumpSha256: Sha256Hex,
  parts: z.number().int().min(1).max(MOVE_MAX_PARTS),
  images: z.array(MoveImage),
  /**
   * Moving to Cortex: the installs of the runners on the computer. A project with no repository becomes the folder on
   * whichever of them is one of Cortex's machines (cortex.md#projects-by-machine-and-folder).
   */
  runners: z.array(z.string().min(1).max(100)).max(8).optional(),
  /**
   * A migration: each project's folder here, for this computer's runner on Cortex. A project of a repository gets it as
   * its checkout there; one with none becomes that folder on it. Cortex sets them once the runner is one of its machines.
   */
  migration: z
    .object({
      checkouts: z
        .array(z.object({ projectId: z.string().min(1).max(100), folder: z.string().min(1).max(1024) }))
        .max(1000),
    })
    .optional(),
  /** Moving to a Cortex on this same computer: its own runner has the folders too, when none of `runners` is its. */
  sameComputer: z.boolean().optional(),
  /** Moving from Cortex: the install of each machine a project's folder is on, by the machine's id there. */
  folderMachines: z
    .array(z.object({ id: z.string().min(1).max(100), instanceId: z.string().min(1).max(100) }))
    .max(1000)
    .optional(),
});
export type MoveManifest = z.infer<typeof MoveManifest>;

/** Where a move stands on Cortex, as the computer asks it. */
export const CortexMoveState = z.enum(["allowed", "exported", "built", "committed", "cancelled"]);
export type CortexMoveState = z.infer<typeof CortexMoveState>;

export const CortexMoveStatus = z.object({
  id: MoveId,
  direction: MoveDirection,
  state: CortexMoveState,
  /** The board on Cortex: the new one moving to it, the one leaving it moving from it. */
  board: MovedBoard.extend({ path: z.string() }).nullable(),
  /** Why it was cancelled. */
  why: z.string().nullable(),
  /** A migration's checkouts on this computer's runner that Cortex couldn't set, each in a sentence. */
  checkouts: z.array(z.string()).default([]),
  /**
   * A migration's: where other machines reach Cortex, for the join it tells them about. Null when it answers on its own
   * computer only.
   */
  machineUrl: z.string().nullable().default(null),
  /** A migration's: whether Cortex answers other computers at all, with an address to give them or not. */
  machineListens: z.boolean().default(false),
});
export type CortexMoveStatus = z.infer<typeof CortexMoveStatus>;

/** `POST /moves/<id>/export`, moving from Cortex: what to fetch, or why the board can't leave now. */
export const MoveExport = z.union([
  z.object({ ok: z.literal(true), manifest: MoveManifest }),
  z.object({ ok: z.literal(false), refusals: z.array(BoardMoveRefusal) }),
]);
export type MoveExport = z.infer<typeof MoveExport>;

// The computer's side, as its move screen shows it.

/** `GET /api/moves/preview?direction=`: what would move from this board, and what stands in the way now. */
export const MovePreview = z.object({
  board: MovedBoard,
  refusals: z.array(BoardMoveRefusal),
  counts: z.object({ tasks: z.number().int(), projects: z.number().int(), images: z.number().int() }),
  /** Images the board has a row for but no file: they can't be moved. */
  missingImages: z.number().int(),
  /** Moving to Cortex: projects with no repository, which agents there can only name by id. */
  withoutRepository: z.array(z.object({ id: z.string(), title: z.string() })),
  /** The Cortex address this computer knows of, to offer. */
  cortexUrl: z.string().nullable(),
});
export type MovePreview = z.infer<typeof MovePreview>;

/** `POST /api/moves`. */
export const StartMoveInput = z.object({
  cortexUrl: z.string().trim().min(1).max(300),
  direction: MoveDirection,
  deleteOld: z.boolean().default(false),
});
export type StartMoveInput = z.infer<typeof StartMoveInput>;

/**
 * - `allowing`: waiting for the owner's yes in the browser.
 * - `checking`, `backing-up`, `archiving`, `copying`, `building`, `committing`, `finishing`: under way.
 * - `waiting`: Cortex can't be reached; it is asked again.
 * - `done`, `failed`, `cancelled`: over.
 */
export const MoveStage = z.enum([
  "allowing",
  "checking",
  "backing-up",
  "archiving",
  "copying",
  "building",
  "committing",
  "finishing",
  "waiting",
  "done",
  "failed",
  "cancelled",
]);
export type MoveStage = z.infer<typeof MoveStage>;

export const isMoveOver = (stage: MoveStage): boolean =>
  stage === "done" || stage === "failed" || stage === "cancelled";

/** A move as the computer's move screen shows it. */
export const MoveView = z.object({
  id: MoveId,
  direction: MoveDirection,
  /** Absent from a server older than migrations: a `move`. */
  kind: MoveKind.default("move"),
  cortexUrl: z.string(),
  /** The board that moves, as it was named where it was. Moving from Cortex, unknown until the owner picks it. */
  boardName: z.string().nullable(),
  deleteOld: z.boolean(),
  stage: MoveStage,
  /**
   * Moving to Cortex, a move that failed with the board here still archived for it: Cortex couldn't be told, so it may
   * have the board. The owner turns this one back on under Boards if it doesn't.
   */
  archivedHere: z.boolean(),
  /** Parts copied of all there are, while copying. */
  progress: z.object({ done: z.number().int(), total: z.number().int() }).nullable(),
  error: z.string().nullable(),
  refusals: z.array(BoardMoveRefusal),
  /** Where the board is now, once the move is done. */
  newBoard: z.object({ name: z.string(), url: z.string() }).nullable(),
  /** What became of the copy it left: archived, deleted, or archived still because deleting it was refused (`oldNote`). */
  old: z.enum(["archived", "deleted"]).nullable(),
  oldNote: z.string().nullable(),
  /** A board made here because the server had none left that runs. */
  madeBoard: z.object({ name: z.string(), path: z.string() }).nullable(),
  /** A migration's checkouts Cortex couldn't set, each in a sentence: the owner sets them there. */
  checkouts: z.array(z.string()),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type MoveView = z.infer<typeof MoveView>;

/** `POST /api/moves`: the move, and the address the owner opens to allow it. */
export const StartedMove = z.object({ move: MoveView, allowUrl: z.string() });
export type StartedMove = z.infer<typeof StartedMove>;

/** What a move leaves behind, for the move screen and the result. */
export const NOT_MOVED = [
  "Sail's run history",
  "Notifications in the inbox",
  "Connected machines: add them to the new board again",
  "Devices and sign-ins",
  "This server's own settings: the backup setup, the T3 Code token, folders on this computer",
] as const;

// --- Migrating an old local board server into a Cortex (#399, docs/features/board-moves.md#migrating-into-cortex) ---

/** The computer: its migration, for a page of its own. `GET …/preview`, `POST` to start, `GET …/current`. */
export const LOCAL_MIGRATION_PATH = "/api/migration";
/** Cortex, under a migration's move once it is committed: `POST` makes a join code for one of the old server's machines. */
export const MOVE_JOIN_CODE_PATH = "/join-code";
/**
 * A migration's move asks Cortex to set the folders it couldn't yet, once this computer's runner joined it: Cortex waits
 * a little for the runner to connect.
 */
export const MOVE_CHECKOUTS_PATH = "/checkouts";

/** A runner, over its connection: the server it works for migrated into a Cortex, so it joins that one with a code. */
export const FLEET_JOIN_SERVER_PATH = "/fleet/join-server";
export const JoinServerNotice = z.object({
  url: z.string().trim().min(1).max(300),
  code: z.string().trim().min(1).max(40),
});
export type JoinServerNotice = z.infer<typeof JoinServerNotice>;
/** What the runner did: joined, or found it works for that Cortex already (`already`). */
export const JoinServerResult = z.object({ already: z.boolean() });
export type JoinServerResult = z.infer<typeof JoinServerResult>;

/**
 * Tables a board's dump leaves out as the server's own, which a migration carries as its owner's history: Sail's runs
 * and digests, the inbox, the feed, Orchestrate's requests, the PR reviews and imports. Rows that name a machine of the
 * old server lose its id and keep its name.
 */
export const MIGRATION_TABLES = [
  "sail_runs",
  "sail_digests",
  "sail_auto_pauses",
  "notifications",
  "social_posts",
  "task_session_requests",
  "repo_pr_reviews",
  "task_imports",
] as const;
export type MigrationTable = (typeof MIGRATION_TABLES)[number];

/**
 * What a migration's copy carries beside the board's dump, at the dump's schema version: it is upgraded with the dump.
 * Travels in the same JSON as the dump, under `migration`.
 */
export const MigrationExtras = z.object({
  tables: z.partialRecord(z.enum(MIGRATION_TABLES), z.array(BackupRow)),
  /** This computer's settings a dump leaves out, which mean the same on the Cortex this computer runs tasks for. */
  settings: z.array(BackupRow),
});
export type MigrationExtras = z.infer<typeof MigrationExtras>;

/** What a project of the old board becomes on Cortex. */
export const MigrationProjectFate = z.enum([
  /** Found by its repository; this computer's folder becomes its checkout on this computer's runner. */
  "repository",
  /** No repository: its folder on this computer's runner (cortex.md#projects-by-machine-and-folder). */
  "folder",
  /** Shares its repository with another project of the board, whose tasks it takes. */
  "combined",
  /** The General project, or one with neither repository nor folder: as it is. */
  "as-is",
]);
export type MigrationProjectFate = z.infer<typeof MigrationProjectFate>;

export const MigrationProject = z.object({
  id: z.string(),
  title: z.string(),
  archived: z.boolean(),
  fate: MigrationProjectFate,
  repository: z.string().nullable(),
  folder: z.string().nullable(),
  /** `combined`: the project of the same repository its tasks go into. */
  into: z.object({ id: z.string(), title: z.string() }).nullable(),
  tasks: z.number().int(),
});
export type MigrationProject = z.infer<typeof MigrationProject>;

/** One board of the old server, as a migration would move it. */
export const MigrationBoard = z.object({
  board: MovedBoard,
  counts: z.object({
    tasks: z.number().int(),
    projects: z.number().int(),
    images: z.number().int(),
    /** Tasks a machine numbered (`#E7`), which get board numbers on Cortex. */
    machineNumbered: z.number().int(),
    sailRuns: z.number().int(),
    notifications: z.number().int(),
  }),
  missingImages: z.number().int(),
  projects: z.array(MigrationProject),
  /** Tasks machines hold, which the migration takes back first. */
  held: z.array(z.string()),
  refusals: z.array(BoardMoveRefusal),
});
export type MigrationBoard = z.infer<typeof MigrationBoard>;

/** A machine of the old server, and whether the migration can point it at Cortex. */
export const MigrationMachine = z.object({
  id: z.string(),
  name: z.string(),
  /**
   * - `connected`: it is told Cortex's address and a join code over its connection, and joins.
   * - `unreachable`: it isn't connected now, or connects only through a pairing: it joins by hand.
   * - `own`: this board server's own runner, which goes with it: nothing to do.
   */
  reach: z.enum(["connected", "unreachable", "own"]),
});
export type MigrationMachine = z.infer<typeof MigrationMachine>;

/** `GET LOCAL_MIGRATION_PATH/preview`. */
export const MigrationPreview = z.object({
  /** The boards that run here, in the order they move. */
  boards: z.array(MigrationBoard),
  /** Boards archived here or that can't be opened, which stay behind: one turned back on moves with the rest. */
  archived: z.array(z.string()),
  machines: z.array(MigrationMachine),
  /** The Cortex address this computer knows of, to offer. */
  cortexUrl: z.string().nullable(),
  /** The old data's folder, which stays as it is, read-only, until the owner removes it. */
  dataDir: z.string(),
});
export type MigrationPreview = z.infer<typeof MigrationPreview>;

export const StartMigrationInput = z.object({ cortexUrl: z.string().trim().min(1).max(300) });
export type StartMigrationInput = z.infer<typeof StartMigrationInput>;

/** What became of pointing one machine at Cortex. */
export const MigratedMachine = z.object({
  id: z.string(),
  name: z.string(),
  state: z.enum(["joined", "already", "unreached", "refused", "own"]),
  why: z.string().nullable(),
  /** Unreached or refused: the command to run on it, with a code from Cortex's Add machine. */
  command: z.string().nullable(),
});
export type MigratedMachine = z.infer<typeof MigratedMachine>;

/**
 * - `allowing`: waiting for the owner's yes in the browser.
 * - `moving`: the boards move, one at a time (`boards`).
 * - `machines`: every board is on Cortex; its machines are pointed at it.
 * - `done`, `failed`, `cancelled`: over. One that failed part way leaves the boards that moved on Cortex.
 */
export const MigrationStage = z.enum(["allowing", "moving", "machines", "done", "failed", "cancelled"]);
export type MigrationStage = z.infer<typeof MigrationStage>;

export const isMigrationOver = (stage: MigrationStage): boolean =>
  stage === "done" || stage === "failed" || stage === "cancelled";

export const MigrationView = z.object({
  id: MoveId,
  cortexUrl: z.string(),
  stage: MigrationStage,
  /** The boards it was started for, by name, in order. */
  boardNames: z.array(z.string()),
  /** Each board's move, in order; empty until the owner said yes. */
  boards: z.array(MoveView),
  machines: z.array(MigratedMachine),
  error: z.string().nullable(),
  /** The owner removed the old copies of the boards that moved. */
  oldRemoved: z.boolean(),
  /** The archived copies here of boards on Cortex, this migration's and earlier ones': Remove old data deletes them. */
  oldBoards: z.array(z.string()),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type MigrationView = z.infer<typeof MigrationView>;

/** `POST LOCAL_MIGRATION_PATH`: the migration, and the address the owner opens to allow it. */
export const StartedMigration = z.object({ migration: MigrationView, allowUrl: z.string() });
export type StartedMigration = z.infer<typeof StartedMigration>;

/** What a migration carries that a move leaves behind. */
export const MIGRATION_KEEPS = [
  "Sail's run history and digests",
  "Notifications in the inbox",
  "Approvals, as they were",
  "This computer's settings: the T3 Code token, the terminal, the social feed",
] as const;

/** What a migration leaves behind. */
export const NOT_MIGRATED = [
  "Devices and sign-ins of this server",
  "The backup to git: Cortex backs up with a key of its own, set up in its Settings under Backup",
  "Archived boards, which stay here",
] as const;

// The migration's words, the same in the app's screen and at the terminal (`<id>-server migrate`).

/** What one project becomes on Cortex, in a line. */
export function migrationProjectLine(project: MigrationProject): string {
  const archived = project.archived ? " (archived)" : "";
  switch (project.fate) {
    case "repository":
      return `${project.title}${archived}: ${project.repository}${
        project.folder ? `, with ${project.folder} as this computer's checkout` : ""
      }`;
    case "folder":
      return `${project.title}${archived}: the folder ${project.folder} on this computer's machine`;
    case "combined":
      return `${project.title}${archived}: combined into ${project.into?.title ?? "another project"}, which has the same repository`;
    case "as-is":
      return `${project.title}${archived}: as it is`;
  }
}

/** Where the migration stands, in a line. */
export function migrationStageLine(migration: Pick<MigrationView, "stage" | "boards" | "boardNames">): string {
  const total = migration.boardNames.length;
  switch (migration.stage) {
    case "allowing":
      return "Waiting for you to allow it on Cortex";
    case "moving": {
      const done = migration.boards.filter((b) => b.stage === "done").length;
      return `Moving the boards: ${done} of ${total} on Cortex`;
    }
    case "machines":
      return "Every board is on Cortex. Pointing the machines at it";
    case "done":
      return total === 1 ? "The board is on Cortex" : `All ${total} boards are on Cortex`;
    case "failed":
      return "The migration didn't finish";
    case "cancelled":
      return "Cancelled";
  }
}

/** What became of one machine, in a line. */
export function migratedMachineLine(machine: MigratedMachine): string {
  switch (machine.state) {
    case "joined":
      return `${machine.name}: joined Cortex`;
    case "already":
      return `${machine.name}: was on Cortex already`;
    case "own":
      return `${machine.name}: this computer's own machine, with nothing to do`;
    case "unreached":
    case "refused":
      return `${machine.name}: ${machine.why ?? "not reached"}. Run there, with a code from Cortex's Add machine: ${machine.command}`;
  }
}
