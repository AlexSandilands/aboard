import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, DEFAULT_CORTEX_PORT, SERVER_NODE_FLAGS, brandEnv } from "@repo/contracts";
import { loadBucket, type BucketConfig } from "@repo/server/bucket";
import { boardDatabase, BOARDS_FOLDER, SERVER_DB_FILE } from "@repo/server/on-disk";
import { applySwitch } from "@repo/server/server-move-switch";
import { runSignInCommand } from "@repo/server/sign-in";
import { boardsForLitestream, boardsToRestore, replicateConfig, restoreConfig, serverEnv } from "./hosting.ts";

// What the image runs (Dockerfile, docs/features/cortex.md#the-image): brings back from the bucket the boards the
// volume hasn't got, then becomes Litestream with the server under it, or the server alone without a bucket.
//
//   (nothing)           start the server
//   health              whether it answers: the image's health check
//   litestream <args>   Litestream with the bucket's config, to look at a backup or restore one by hand
//   sign-in setup       a one-time link that adds a passkey (docs/features/cortex.md#passkeys)
//   sign-in devices     where the owner is signed in, and which can manage Cortex; sign-in allow <id> lets one

const LITESTREAM = "/usr/local/bin/litestream";
const SERVER = fileURLToPath(new URL("./cortex.mjs", import.meta.url));
/** Outside the volume: it holds the bucket's keys. */
const CONFIG_PATH = "/tmp/litestream.yml";
/** The `node` user of the base image. */
const USER = { uid: 1000, gid: 1000, home: "/home/node" };

const say = (message: string) => console.log(`[${BRAND.id}] ${message}`);

function fail(message: string): never {
  console.error(`[${BRAND.id}] ${message}`);
  process.exit(1);
}

/**
 * A host mounts its volume as root's, so the image starts as root, hands the volume over and stays root no longer.
 * Started as another user (`docker run --user`) it has nothing to give up, and that user must own the volume.
 */
function dropRoot(dataDir: string): void {
  if (process.getuid?.() !== 0) return;
  const { status } = spawnSync("chown", ["-R", `${USER.uid}:${USER.gid}`, dataDir], { stdio: "inherit" });
  if (status !== 0) fail(`can't make ${dataDir} writable for the server`);
  process.setgroups!([USER.gid]);
  process.setgid!(USER.gid);
  process.setuid!(USER.uid);
  process.env.HOME = USER.home;
}

/** Whether `dir` is on the container's own disk, which goes when the container does. */
const isEphemeral = (dir: string): boolean => statSync(dir).dev === statSync("/").dev;

/** Becomes `file`, which then gets the host's signals itself and whose exit is the container's. */
function become(file: string, args: string[], env: NodeJS.ProcessEnv): never {
  const given = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return process.execve!(file, [file, ...args], Object.fromEntries(given));
}

async function health(env: NodeJS.ProcessEnv): Promise<never> {
  const port = env[brandEnv("PORT")] ?? DEFAULT_CORTEX_PORT;
  const ok = await fetch(`http://127.0.0.1:${port}/api/health`).then(
    (res) => res.ok,
    () => false,
  );
  process.exit(ok ? 0 : 1);
}

const configure = (text: string, path = CONFIG_PATH) => writeFileSync(path, text, { mode: 0o600 });

/**
 * Brings back the list of boards and each board on it that the volume hasn't got. One that can't be read stops the
 * start: the server would otherwise make a new board on the spot, and that would take the place of the one in the bucket.
 */
function restoreAll(bucket: BucketConfig, dataDir: string, env: NodeJS.ProcessEnv): void {
  /** Does nothing when the file is there, or the bucket has no copy of it yet. */
  const restore = (path: string, what: string) => {
    const { status } = spawnSync(LITESTREAM, ["restore", "-if-db-not-exists", "-if-replica-exists", path], {
      env,
      stdio: "inherit",
    });
    if (status !== 0) {
      fail(`couldn't check the bucket for a backup of ${what}, so the server wasn't started. The error is above.`);
    }
  };
  configure(restoreConfig(bucket, dataDir, []));
  restore(join(dataDir, SERVER_DB_FILE), "the list of boards");
  let boards: ReturnType<typeof boardsToRestore>;
  try {
    boards = boardsToRestore(dataDir);
  } catch (error) {
    fail(`couldn't read the list of boards, so the server wasn't started: ${(error as Error).message}`);
  }
  configure(restoreConfig(bucket, dataDir, boards));
  for (const board of boards) {
    const path = boardDatabase(dataDir, board);
    const there = existsSync(path);
    restore(path, board.name === null ? "the board" : `the board "${board.name}"`);
    if (board.name === null || there) continue;
    if (existsSync(path)) say(`brought back the board "${board.name}"`);
    else console.warn(`[${BRAND.id}] WARNING: the bucket has no copy of the board "${board.name}"`);
  }
}

function start(command: string | undefined, args: string[], given: NodeJS.ProcessEnv): never {
  const dataDir = given[brandEnv("HOME")]!;
  mkdirSync(dataDir, { recursive: true });
  dropRoot(dataDir);
  let bucket: BucketConfig | null;
  try {
    bucket = loadBucket(given);
  } catch (error) {
    fail((error as Error).message);
  }
  const env = { ...given, HOME: process.env.HOME, LITESTREAM_CONFIG: CONFIG_PATH };

  if (command === "litestream") {
    if (!bucket) fail(`there is no backup bucket: ${brandEnv("BUCKET")} isn't set`);
    // A config of its own: the running server's Litestream reads CONFIG_PATH, which this one mustn't change.
    const config = join(mkdtempSync(join(tmpdir(), `${BRAND.id}-litestream-`)), "litestream.yml");
    const boards = boardsForLitestream(dataDir, (message) => console.warn(`[${BRAND.id}] WARNING: ${message}`));
    configure(restoreConfig(bucket, dataDir, boards), config);
    become(LITESTREAM, args, { ...env, LITESTREAM_CONFIG: config });
  }
  if (command === "sign-in") {
    // As the server's user, after dropRoot: a database file root wrote beside it would be one the server can't open.
    process.exit(runSignInCommand(args, { env, program: "node /app/entrypoint.mjs" }));
  }
  if (command !== undefined)
    fail(
      `unknown command "${command}" (health, litestream <arguments>, sign-in setup, sign-in devices, sign-in allow <id>)`,
    );

  if (isEphemeral(dataDir)) {
    console.warn(
      `[${BRAND.id}] WARNING: no volume is mounted at ${dataDir}, so the board is lost with this container. Mount one there.`,
    );
  }
  if (!bucket) {
    console.warn(
      `[${BRAND.id}] WARNING: running without a bucket. If the volume is lost, so is the board, unless it is backed up ` +
        `to GitHub, which Settings can connect. Set ${brandEnv("BUCKET")} ` +
        "and its keys to copy it to an S3 bucket (docs/guide/hosting.md).",
    );
    become(process.execPath, [...SERVER_NODE_FLAGS, SERVER], env);
  }

  say(`backing up to the bucket ${bucket.name}`);
  // A server move's copy goes in before Litestream opens the databases it replaces (ADR 0043): the server stopped for it.
  const switched = applySwitch(dataDir);
  if (switched) say(`switched to the copy of the server move ${switched}`);
  restoreAll(bucket, dataDir, env);
  // Litestream watches it from the start, so it has to be there.
  mkdirSync(join(dataDir, BOARDS_FOLDER), { recursive: true });
  configure(replicateConfig(bucket, dataDir));
  become(LITESTREAM, ["replicate", "-exec", [process.execPath, ...SERVER_NODE_FLAGS, SERVER].join(" ")], env);
}

const [command, ...args] = process.argv.slice(2);
const env = serverEnv(process.env);
if (command === "health") await health(env);
start(command, args, env);
