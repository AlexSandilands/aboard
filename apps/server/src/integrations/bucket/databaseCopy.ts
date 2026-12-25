import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BucketConfig } from "../../bucketConfig.ts";
import type { BucketStore } from "./s3.ts";

// How far the copy of the database is (docs/features/cortex.md#how-the-backups-are-doing). Litestream makes that copy in
// a process of its own and has nothing to ask, so this reads the files it leaves: one per sync, named after the changes
// it holds (`<first>-<last>.ltx`, in hex), on the volume first and then in the bucket.

/** Litestream's files for single syncs, the newest of which are always kept: `0` on disk, `0000` in the bucket. */
const CHANGE = /^[0-9a-f]{16}-([0-9a-f]{16})\.ltx$/;
/**
 * How long a change may take to get there before it counts as stuck, and Litestream to make its folder after a start.
 * It sends changes every second.
 */
const STUCK_MS = 60_000;

const lastChange = (names: readonly string[]): { name: string; change: string } | null => {
  const changes = names.flatMap((name) => {
    const change = CHANGE.exec(basename(name))?.[1];
    return change ? [{ name, change }] : [];
  });
  return changes.reduce<(typeof changes)[number] | null>((a, b) => (a && a.change >= b.change ? a : b), null);
};

export interface DatabaseCopy {
  lastCopiedAt: string | null;
  /** Why the newest changes aren't in the bucket. */
  problem: string | null;
  /** Litestream has the database: it keeps files of its own beside it. */
  taken: boolean;
}

/**
 * Has Litestream try a database again that it doesn't have. It takes up a new board's as the file appears, and gives up on
 * one that is locked just then ("register database with store … database is locked") until that file is written again.
 * In WAL mode that is at the next checkpoint, some 4 MB of changes later, and until then the board isn't in the bucket.
 * Setting the version to what it is changes nothing, and gives the checkpoint something to write.
 */
export function offerToLitestream(dbPath: string): void {
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    // Short: it holds up the server, and it is tried again.
    db.exec("PRAGMA busy_timeout = 200");
    const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    db.exec(`PRAGMA user_version = ${user_version}; PRAGMA wal_checkpoint(PASSIVE);`);
  } finally {
    db.close();
  }
}

/** Compares what Litestream has on the volume with what is in the bucket. Throws when the bucket can't be read. */
export async function readDatabaseCopy(deps: {
  dbPath: string;
  bucket: Pick<BucketConfig, "path">;
  store: Pick<BucketStore, "list">;
  /** When this server started. */
  startedAt: Date;
  now: Date;
}): Promise<DatabaseCopy> {
  const local = join(dirname(deps.dbPath), `.${basename(deps.dbPath)}-litestream`, "ltx", "0");
  let here: { change: string; at: number } | null = null;
  let running = true;
  try {
    const newest = lastChange(readdirSync(local));
    if (newest) here = { change: newest.change, at: statSync(join(local, newest.name)).mtimeMs };
  } catch (error) {
    // Gone between the two, or never there: a server started without the image's entrypoint has no Litestream.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    running = false;
  }
  const files = await deps.store.list(`${deps.bucket.path.replace(/^\/+|\/+$/g, "")}/0000/`);
  const newest = lastChange(files.map((file) => file.key));
  const lastCopiedAt = files.find((file) => file.key === newest?.name)?.lastModified || null;
  if (!running) {
    const starting = deps.now.getTime() - deps.startedAt.getTime() < STUCK_MS;
    return {
      lastCopiedAt,
      taken: false,
      problem: starting
        ? null
        : "Litestream isn't running beside this server, so the database isn't copied. The Docker image runs it.",
    };
  }
  const behind = here !== null && here.change > (newest?.change ?? "");
  const stuck = behind && deps.now.getTime() - here!.at > STUCK_MS;
  return {
    lastCopiedAt,
    taken: true,
    problem: stuck ? "The latest changes haven't reached the bucket. Litestream's error is in the server's log." : null,
  };
}
