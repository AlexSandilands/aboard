import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, DEFAULT_CORTEX_PORT, SERVER_NODE_FLAGS, brandEnv, shellWord } from "@repo/contracts";
import { loadBucket, type BucketConfig } from "@repo/server/bucket";
import { IMAGE_LEVEL } from "@repo/server/image-level";
import { createImageLauncher, imageUpdateUnderWay, type PickedServer } from "@repo/server/image-update";
import { boardDatabase, BOARDS_FOLDER, SERVER_DB_FILE } from "@repo/server/on-disk";
import { applySwitch } from "@repo/server/server-move-switch";
import { runSignInCommand } from "@repo/server/sign-in";
import { createAnswering } from "./answering.ts";
import {
  boardsForLitestream,
  boardsToRestore,
  inMemory,
  replicateConfig,
  restoreConfig,
  serverEnv,
  updateAnswers,
} from "./hosting.ts";
import { createTrials, type TrialCommand } from "./trials.ts";

// What the image runs (Dockerfile, docs/features/cortex.md#the-image): brings back from the bucket the boards the
// volume hasn't got, then becomes Litestream with the server under it, or the server alone without a bucket. The server is
// the image's own, or a newer release on the volume (ADR 0060); while one of those is on trial it stays above them.
//
//   (nothing)           start the server
//   health              whether it answers: the image's health check
//   litestream <args>   Litestream with the bucket's config, to look at a backup or restore one by hand
//   sign-in setup       a one-time link that adds a passkey (docs/features/cortex.md#passkeys)
//   sign-in devices     where the owner is signed in, and which can manage Cortex; sign-in allow <id> lets one

const LITESTREAM = "/usr/local/bin/litestream";
const ANSWER = new URL("./answer.mjs", import.meta.url);
const OWN_SERVER = fileURLToPath(new URL("./cortex.mjs", import.meta.url));
/** Outside the volume: it holds the bucket's keys. */
const CONFIG_PATH = "/tmp/litestream.yml";
/** How the owner runs this file by hand. */
const PROGRAM = "node /app/entrypoint.mjs";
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
  // Links in the volume themselves, never what they point at: that could be the image's, which stays root's.
  const { status } = spawnSync("chown", ["-Rh", `${USER.uid}:${USER.gid}`, realpathSync(dataDir)], {
    stdio: "inherit",
  });
  if (status !== 0) fail(`can't make ${dataDir} writable for the server`);
  process.setgroups!([USER.gid]);
  process.setgid!(USER.gid);
  process.setuid!(USER.uid);
  process.env.HOME = USER.home;
}

/** Whether `dir` is on the container's own disk, which goes when the container does, or in memory, which goes as it stops. */
const isEphemeral = (dir: string): boolean => statSync(dir).dev === statSync("/").dev || inMemory(statfsSync(dir).type);

/** Becomes `file`, which then gets the host's signals itself and whose exit is the container's. */
function become(file: string, args: string[], env: NodeJS.ProcessEnv): never {
  const given = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return process.execve!(file, [file, ...args], Object.fromEntries(given));
}

async function health(env: NodeJS.ProcessEnv): Promise<never> {
  // A new version that is still on trial doesn't answer yet, and no host may end it for that. A trial ends by itself.
  if (imageUpdateUnderWay(env[brandEnv("HOME")]!)) process.exit(0);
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

/** Starts `server`, with Litestream above it when there is a bucket, whose databases the volume then has. */
function commandFor(server: PickedServer, bucket: BucketConfig | null, env: NodeJS.ProcessEnv): TrialCommand {
  const node = [...SERVER_NODE_FLAGS, server.path ?? OWN_SERVER];
  if (!bucket) return { file: process.execPath, args: node, env };
  return { file: LITESTREAM, args: ["replicate", "-exec", [process.execPath, ...node].map(shellWord).join(" ")], env };
}

/** Everything the server finds on the volume as it starts, but for an update of itself. */
function prepareData(bucket: BucketConfig | null, dataDir: string, env: NodeJS.ProcessEnv, onTrial: boolean): void {
  if (!bucket) return;
  // A version on trial has all of it: the one before ran on it. And what its last try left of the list of boards may not
  // read here, which would end every start before it is counted, so the way back would never come.
  if (!onTrial) {
    // A server move's copy goes in before Litestream opens the databases it replaces (ADR 0043): the server stopped for it.
    const switched = applySwitch(dataDir);
    if (switched) say(`switched to the copy of the server move ${switched}`);
    restoreAll(bucket, dataDir, env);
  }
  // Litestream watches it from the start, so it has to be there.
  mkdirSync(join(dataDir, BOARDS_FOLDER), { recursive: true });
  configure(replicateConfig(bucket, dataDir, onTrial));
}

const orFail = <T>(work: () => T): T => {
  try {
    return work();
  } catch (error) {
    fail(`the server wasn't started: ${(error as Error).message}.`);
  }
};

async function start(command: string | undefined, args: string[], given: NodeJS.ProcessEnv): Promise<never> {
  const dataDir = given[brandEnv("HOME")]!;
  mkdirSync(dataDir, { recursive: true });
  dropRoot(dataDir);
  let bucket: BucketConfig | null;
  try {
    bucket = loadBucket(given);
  } catch (error) {
    fail((error as Error).message);
  }
  const ephemeral = isEphemeral(dataDir);
  const env = {
    ...given,
    HOME: process.env.HOME,
    LITESTREAM_CONFIG: CONFIG_PATH,
    // A release on the volume runs in whatever role this says; the image's own has no choice (main.ts).
    [brandEnv("ROLE")]: "cortex",
    [brandEnv("IMAGE_VERSION")]: BRAND.version,
    [brandEnv("IMAGE_LEVEL")]: String(IMAGE_LEVEL),
    [brandEnv("IMAGE_VOLUME")]: ephemeral ? "0" : "1",
  };
  const launcher = createImageLauncher({ dataDir, level: IMAGE_LEVEL });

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
    if (imageUpdateUnderWay(dataDir)) fail("an update is under way. Run this again once it is done");
    // The one that runs on this data: an older one could damage it.
    const { path } = orFail(launcher.choose);
    if (path) become(process.execPath, [path, "sign-in", ...args], { ...env, [brandEnv("COMMAND")]: PROGRAM });
    process.exit(runSignInCommand(args, { env, program: PROGRAM }));
  }
  if (command !== undefined)
    fail(
      `unknown command "${command}" (health, litestream <arguments>, sign-in setup, sign-in devices, sign-in allow <id>)`,
    );

  if (ephemeral) {
    console.warn(
      `[${BRAND.id}] WARNING: ${dataDir} isn't on a volume that outlasts this container, so the board is lost with it. Mount one there.`,
    );
  }
  if (!bucket) {
    console.warn(
      `[${BRAND.id}] WARNING: running without a bucket. If the volume is lost, so is the board, unless it is backed up ` +
        `to GitHub, which Settings can connect. Set ${brandEnv("BUCKET")} ` +
        "and its keys to copy it to an S3 bucket (docs/guide/hosting.md).",
    );
  } else say(`backing up to the bucket ${bucket.name}`);

  const answering = createAnswering(ANSWER, updateAnswers(env), (why) =>
    console.warn(
      `[${BRAND.id}] WARNING: a health check isn't answered during this update, so a host may end it before it is done: ${why}`,
    ),
  );
  let trials: ReturnType<typeof createTrials> | null = null;
  for (;;) {
    // From here to the end of the update: the copy, each try and the way back may all take minutes.
    if (imageUpdateUnderWay(dataDir)) await answering.start();
    // Before Litestream opens a database, which an update copies or puts back.
    const update = await launcher.settle().catch((error: Error) => {
      fail(`couldn't go on with the update yet, so the server wasn't started: ${error.message}`);
    });
    prepareData(bucket, dataDir, env, update === "try");
    const server = orFail(launcher.pick);
    if (server.path) say(`starting ${server.version} from the volume, the image is ${BRAND.version}`);
    const run = commandFor(server, bucket, env);
    if (update === "none") {
      await answering.stop();
      become(run.file, run.args, run.env);
    }
    trials ??= createTrials({ ...launcher, answering });
    const end = await trials.run(run);
    if (end !== "again") process.exit(end);
  }
}

const [command, ...args] = process.argv.slice(2);
const env = serverEnv(process.env);
if (command === "health") await health(env);
await start(command, args, env);
