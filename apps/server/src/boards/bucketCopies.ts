import { join } from "node:path";
import { boardsBucketPath, BUCKET_KEEPS_MS, serverBucketPath, type BucketConfig } from "../bucketConfig.ts";
import type { BoardsRepo, DeletedBoard } from "../db/repos/boards.ts";
import { readDatabaseCopy } from "../integrations/bucket/databaseCopy.ts";
import { createBucketStore } from "../integrations/bucket/s3.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { scrub } from "../logging.ts";
import { SERVER_DB_FILE } from "./onDisk.ts";
import { track } from "../integrations/loopMonitor.ts";

// What of a cloud server's bucket belongs to no board that is there (docs/features/cortex.md#several-boards): whether
// Litestream's copy of the list of boards is up to date, and the copies of deleted boards, which go when they can't be
// wanted any more.

const LIST_EVERY_MS = 60_000;
const DELETED_EVERY_MS = 60 * 60 * 1000;
/** Litestream's own files under a database's folder: `<level>/<first>-<last>.ltx`, in hex. */
const LITESTREAM_FILE = /^[0-9a-f]{4}\/[0-9a-f]{16}-[0-9a-f]{16}\.ltx$/;

export interface BucketCopies {
  /** Why the latest changes to the list of boards aren't in the bucket. */
  problem(): string | null;
  /** Looks at what is due. */
  pass(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createBucketCopies(deps: {
  bucket: BucketConfig;
  homeDir: string;
  boards: Pick<BoardsRepo, "all" | "deleted" | "copiesGone">;
  log: Logger;
  fetch?: typeof fetch;
  now?: () => Date;
}): BucketCopies {
  const { bucket, boards, log } = deps;
  const now = deps.now ?? (() => new Date());
  const store = createBucketStore(bucket, deps.fetch ? { fetch: deps.fetch } : {});
  const startedAt = now();
  let problem: string | null = null;
  let nextDeleted = 0;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;

  const lookAtList = async () => {
    try {
      const copy = await readDatabaseCopy({
        dbPath: join(deps.homeDir, SERVER_DB_FILE),
        bucket: { path: serverBucketPath(bucket) },
        store,
        startedAt,
        now: now(),
      });
      problem = copy.problem && `The list of boards: ${copy.problem}`;
    } catch (error) {
      problem = `The list of boards: ${messageOf(error)}`;
    }
  };

  const filesOf = async ({ id, first }: DeletedBoard): Promise<string[]> => {
    const under = async (prefix: string) => (await store.list(prefix)).map((file) => file.key);
    if (!first) return under(`${boardsBucketPath(bucket)}/${id}/`);
    // Another board's database is in the data dir now, and is copied to the same place: what is there is its own.
    if (boards.all().some((board) => board.first)) return [];
    // The folder is one its owner chose, so anything else in it is theirs.
    const folder = `${bucket.path.replace(/^\/+|\/+$/g, "")}/`;
    const database = (await under(folder)).filter((key) => LITESTREAM_FILE.test(key.slice(folder.length)));
    return [...database, ...(await under(`${bucket.images}/`))];
  };

  const removeDeleted = async () => {
    const at = now().getTime();
    if (at < nextDeleted) return;
    nextDeleted = at + DELETED_EVERY_MS;
    for (const board of boards.deleted()) {
      if (board.copiesGone || at - Date.parse(board.deletedAt) < BUCKET_KEEPS_MS) continue;
      try {
        for (const key of await filesOf(board)) await store.delete(key);
        boards.copiesGone(board.id);
        logInfo(log, "boards", `deleted the copies of the deleted board ${board.id} from the bucket`);
      } catch (error) {
        log.warn(scrub(`[boards] couldn't delete the copies of a deleted board from the bucket: ${messageOf(error)}`));
      }
    }
  };

  const pass = () =>
    (inFlight ??= Promise.all([lookAtList(), removeDeleted()])
      .then(() => undefined)
      .finally(() => {
        inFlight = null;
      }));
  const run = () =>
    void track("the bucket's list of boards", pass).catch((error: unknown) =>
      log.warn(scrub(`[boards] the bucket's copies: ${messageOf(error)}`)),
    );

  return {
    problem: () => problem,
    pass,
    start() {
      if (timer) return;
      timer = setInterval(run, LIST_EVERY_MS).unref();
      run();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
