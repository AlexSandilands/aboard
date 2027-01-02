import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRAND, brandEnv, DEFAULT_CORTEX_PORT, type UpdatingHealth } from "@repo/contracts";
import {
  boardInBucket,
  boardsBucketPath,
  BUCKET_KEEPS_MS,
  serverBucketPath,
  type BucketConfig,
} from "@repo/server/bucket";
import {
  BOARD_DB_FILE,
  boardDatabase,
  BOARDS_FOLDER,
  boardsOnDisk,
  SERVER_DB_FILE,
  type BoardPlace,
} from "@repo/server/on-disk";
import type { Answers } from "./answer.ts";

// What the image makes of the environment its host gives it (docs/features/cortex.md#the-image). Apart from
// entrypoint.ts, which acts on it, so it can be tested without a container.

export type Env = Record<string, string | undefined>;

/** Where the image keeps its data: the path to mount a volume at. */
const DATA_DIR = "/data";

/** What `statfs` calls the filesystems that are only in memory: tmpfs and ramfs. */
const IN_MEMORY = new Set([0x01021994, 0x858458f6]);
/** Whether a filesystem of this `statfs` type is empty again once the container has stopped, though it is a mount. */
export const inMemory = (type: number): boolean => IN_MEMORY.has(type >>> 0);

/** A variable's value, or undefined when it is unset or blank, as Compose and Railway leave one nobody filled in. */
const read = (env: Env, name: string): string | undefined => env[name]?.trim() || undefined;

/** The service's page on Railway, by the ids it gives every deployment: where the owner updates it. */
function railwayPage(env: Env): string | undefined {
  const [project, service, environment] = ["PROJECT", "SERVICE", "ENVIRONMENT"].map((of) =>
    read(env, `RAILWAY_${of}_ID`),
  );
  if (!project || !service || !environment) return undefined;
  const ids = [project, service, environment].map(encodeURIComponent);
  return `https://railway.com/project/${ids[0]}/service/${ids[1]}?environmentId=${ids[2]}`;
}

/**
 * The server's environment in the image: its data on the volume, listening beyond the container, and on Railway what
 * Railway already says (its proxy, the port it calls and the public address). Anything set by hand wins.
 */
export function serverEnv(env: Env): Env {
  const domain = read(env, "RAILWAY_PUBLIC_DOMAIN");
  const defaults: Record<string, string | undefined> = {
    HOME: read(env, "RAILWAY_VOLUME_MOUNT_PATH") ?? DATA_DIR,
    BIND: "public",
    PORT: read(env, "PORT"),
    PROXY: read(env, "RAILWAY_PROJECT_ID") && "railway",
    // How it is updated (docs/features/cortex.md#new-versions).
    RUN_BY: read(env, "RAILWAY_PROJECT_ID") ? "railway" : "docker",
    HOST_PAGE: railwayPage(env),
    // Not beside a redirect URL set by hand, which may name another address of the server, and gives it its own. No
    // redirect URL by default: WorkOS's comes from this address, and one of Railway's own would refuse a `PUBLIC_URL`
    // set by hand for a domain of the user's.
    PUBLIC_URL: domain && !read(env, brandEnv("WORKOS_REDIRECT_URL")) ? `https://${domain}` : undefined,
  };
  const set = Object.entries(defaults).map(([key, value]) => {
    const name = brandEnv(key);
    return [name, read(env, name) ?? value];
  });
  return { ...env, ...Object.fromEntries(set) };
}

/** What is answered in the server's place during an update, where the server with this `serverEnv` listens (`startServer`). */
export function updateAnswers(env: Env): Answers {
  const bind = env[brandEnv("BIND")];
  const message = `${BRAND.name} is being updated. Try again in a few minutes.`;
  return {
    port: Number(env[brandEnv("PORT")] ?? DEFAULT_CORTEX_PORT),
    hosts: bind === "public" || bind === "private" ? ["::", "0.0.0.0"] : ["127.0.0.1"],
    privateOnly: bind === "private",
    health: JSON.stringify({ ok: false, id: BRAND.id, updating: true } satisfies UpdatingHealth),
    away: JSON.stringify({ error: { code: "UNAVAILABLE", message } }),
  };
}

/** A database, or a folder of them that Litestream watches, and the folder in the bucket it is copied to. */
interface Entry {
  at: { path: string } | { dir: string; pattern: string; recursive: boolean; watch: boolean };
  to: string;
}

function litestreamConfig(bucket: BucketConfig, entries: readonly Entry[]): string {
  const config = {
    dbs: entries.map(({ at, to }) => ({
      ...at,
      replica: {
        type: "s3",
        bucket: bucket.name,
        path: to,
        endpoint: bucket.endpoint ?? undefined,
        region: bucket.region ?? undefined,
        "access-key-id": bucket.accessKeyId,
        "secret-access-key": bucket.secretAccessKey,
        // Most stores need it, and it does no harm in the rest. Litestream only does it for the ones it knows.
        "sign-payload": true,
        "force-path-style": bucket.pathStyle,
        // As Litestream does for Tigris under its own address.
        ...(bucket.railway ? { "require-content-md5": false } : {}),
      },
    })),
    // How far back a restore can go.
    snapshot: { interval: "24h", retention: `${BUCKET_KEEPS_MS / 3_600_000}h` },
  };
  // JSON is YAML, whose strings may also spell a character by its code. Litestream expands `$NAME` in the file before it
  // reads it as YAML, so a $ in a key has to hide from that.
  return JSON.stringify(config, null, 2).replaceAll("$", "\\x24");
}

const listEntry = (bucket: BucketConfig, dataDir: string): Entry => ({
  at: { path: join(dataDir, SERVER_DB_FILE) },
  to: serverBucketPath(bucket),
});
const FIRST: BoardPlace = { id: "", first: true };
const boardEntry = (bucket: BucketConfig, dataDir: string, board: BoardPlace): Entry => ({
  at: { path: boardDatabase(dataDir, board) },
  to: boardInBucket(bucket, board, BOARD_DB_FILE).path,
});

/**
 * Whether Litestream is told of the first board's database, for which it otherwise waits forever, warning every minute.
 * Only left out when the list has boards, none of them the first, and no such file is there either: the server makes or
 * takes in a first board only as it starts, with an empty list or from that file. When unsure it stays, as a needless
 * warning is better than a board without a backup.
 */
export function copiesFirstBoard(dataDir: string): boolean {
  if (existsSync(boardDatabase(dataDir, FIRST))) return true;
  try {
    const boards = boardsOnDisk(dataDir) ?? [];
    return boards.length === 0 || boards.some((board) => board.first);
  } catch {
    return true;
  }
}

/**
 * Litestream's config for copying every database in `dataDir` to the bucket. It watches the boards' folder, so a board
 * made while the server runs is copied too, to the place `restoreConfig` looks for it in. A version on trial may have left
 * a list that can't be read here, so `onTrial` keeps the first board without looking.
 */
export function replicateConfig(bucket: BucketConfig, dataDir: string, onTrial: boolean): string {
  const watched = { dir: join(dataDir, BOARDS_FOLDER), pattern: BOARD_DB_FILE, recursive: true, watch: true };
  return litestreamConfig(bucket, [
    listEntry(bucket, dataDir),
    ...(onTrial || copiesFirstBoard(dataDir) ? [boardEntry(bucket, dataDir, FIRST)] : []),
    { at: watched, to: boardsBucketPath(bucket) },
  ]);
}

/** The config for bringing databases back, which Litestream only does for those it is told of by name. */
export function restoreConfig(bucket: BucketConfig, dataDir: string, boards: readonly BoardPlace[]): string {
  return litestreamConfig(bucket, [
    listEntry(bucket, dataDir),
    ...boards.map((board) => boardEntry(bucket, dataDir, board)),
  ]);
}

/**
 * The boards to look for in the bucket: those the server's list has, archived ones too. Without a list it is a server
 * from before there was one, or a new one, and has the first board at most.
 */
export const boardsToRestore = (dataDir: string): Array<BoardPlace & { name: string | null }> =>
  boardsOnDisk(dataDir) ?? [{ ...FIRST, name: null }];

/**
 * The boards `litestream <arguments>` is told of. A list that can't be read is what it is there to fix by hand, so it
 * doesn't stop it: the config then has the list and the first board, and `warn` says why the rest aren't in it.
 */
export function boardsForLitestream(
  dataDir: string,
  warn: (message: string) => void,
): Array<BoardPlace & { name: string | null }> {
  try {
    return boardsToRestore(dataDir);
  } catch (error) {
    warn(
      `the list of boards can't be read (${(error as Error).message}), so only it and the first board are in the ` +
        "config: restore the list first, then run this again for the others",
    );
    return [{ ...FIRST, name: null }];
  }
}
