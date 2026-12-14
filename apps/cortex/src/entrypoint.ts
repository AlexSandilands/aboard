import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, DEFAULT_CORTEX_PORT, brandEnv } from "@repo/contracts";
import { loadBucket, type BucketConfig } from "@repo/server/bucket";
import { litestreamConfig, serverEnv } from "./hosting.ts";

// What the image runs (Dockerfile, docs/features/cortex.md#the-image): brings the board back from the bucket when the
// volume has none, then becomes Litestream with the server under it, or the server alone without a bucket.
//
//   (nothing)           start the server
//   health              whether it answers: the image's health check
//   litestream <args>   Litestream with the bucket's config, to look at a backup or restore one by hand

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

function start(command: string | undefined, args: string[], given: NodeJS.ProcessEnv): never {
  const dataDir = given[brandEnv("HOME")]!;
  mkdirSync(dataDir, { recursive: true });
  dropRoot(dataDir);
  const dbPath = join(dataDir, "data.sqlite");
  let bucket: BucketConfig | null;
  try {
    bucket = loadBucket(given);
  } catch (error) {
    fail((error as Error).message);
  }
  const env = { ...given, HOME: process.env.HOME, LITESTREAM_CONFIG: CONFIG_PATH };
  if (bucket) writeFileSync(CONFIG_PATH, litestreamConfig(bucket, dbPath), { mode: 0o600 });

  if (command === "litestream") {
    if (!bucket) fail(`there is no backup bucket: ${brandEnv("BUCKET")} isn't set`);
    become(LITESTREAM, args, env);
  }
  if (command !== undefined) fail(`unknown command "${command}" (health, litestream <arguments>)`);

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
    become(process.execPath, [SERVER], env);
  }

  // Does nothing when there is a database, or no backup of one yet. A bucket that can't be read stops the start: a new
  // board would otherwise be made on the spot, and take the place of the one in the bucket.
  say(`backing up to the bucket ${bucket.name}`);
  const restore = spawnSync(LITESTREAM, ["restore", "-if-db-not-exists", "-if-replica-exists", dbPath], {
    env,
    stdio: "inherit",
  });
  if (restore.status !== 0) {
    fail("couldn't check the bucket for a backup, so the server wasn't started. Litestream's error is above.");
  }
  become(LITESTREAM, ["replicate", "-exec", `${process.execPath} ${SERVER}`], env);
}

const [command, ...args] = process.argv.slice(2);
const env = serverEnv(process.env);
if (command === "health") await health(env);
start(command, args, env);
