/**
 * `pnpm backup`: export the board to JSON and restore it.
 *
 *   pnpm backup export [--dir <folder> | --file <file>]       default: <data dir>/backup
 *   pnpm backup import <folder|file> [--machine <name>] [--force]                 replaces the whole board; the server must be stopped
 *   pnpm backup restore-task <folder|file> <number> [--machine <name>] [--force]  puts one task back; stop the server first
 *
 * Each takes `--board <name or id>`; without it, it is about the first board, whether or not the server runs.
 * A folder is a dump (a machine folder, or a flat backup from before machine folders) or a git backup repo, whose
 * machine `--machine` picks (not needed when it holds one).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BRAND,
  brandEnv,
  parseTaskNumberRef,
  taskNumberValue,
  type BoardDump,
  type TaskNumberValue,
} from "@repo/contracts";
import { boardConfig } from "../boards/folders.ts";
import { boardsOnDisk } from "../boards/onDisk.ts";
import { folderKind, runnerEvidence } from "../boards/legacyFolder.ts";
import { defaultHomeDir, loadConfig, type Config } from "../config.ts";
import { createContext } from "../context.ts";
import { openShared } from "../boards/takeShared.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { AppError } from "../errors.ts";
import { dumpBoard } from "../services/backup/dump.ts";
import { dumpFileJson, readDump, writeDumpDir } from "../services/backup/files.ts";
import { resolveDumpDir } from "../services/backup/repo.ts";
import { assertCloudDump, keepShared, restoreBoard, upgradeDump } from "../services/backup/restore.ts";
import { replaceSharedRows, SHARED_EXPORTED, sharedRowsIn } from "../services/backup/shared.ts";
import { runningServerUrl } from "../serverFile.ts";

const USAGE = `Usage:
  pnpm backup export [--dir <folder> | --file <file>]
  pnpm backup import <folder|file> [--machine <name>] [--force]
  pnpm backup restore-task <folder|file> <number> [--machine <name>] [--force]

Each takes --board <name or id>, for another board than the first one.
A backup repo with several machines needs --machine: the machine's folder or name.`;

/**
 * The server's env as this command reads it: only where the data is matters, as the command serves nothing. A cloud
 * host's sign-in needs variables only the server has (and its address, or a proxy, would refuse a sign-in that lets
 * anyone in), so the command stands in for it, on this computer only, with a secret of its own that nothing keeps.
 *
 * The data is `CORTEX_HOME`'s when it is set, as the launcher reads it (`localCortexEnv`). Otherwise it is `HOME`'s, as a
 * cloud host sets it, unless `HOME` holds something else: an old install's names the board server's folder from before
 * Cortex, which this command never opens (opening upgrades it), and a background service's may name its runner's. Then
 * it is Cortex's default.
 */
function offline(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [brandEnv("BIND")]: _bind, [brandEnv("PROXY")]: _proxy, [brandEnv("TOKEN")]: _token, ...rest } = env;
  const home = env[brandEnv("HOME")]?.trim() || undefined;
  const cortexHome = env[brandEnv("CORTEX_HOME")]?.trim() || undefined;
  let dataHome = cortexHome ?? home;
  if (!cortexHome && home) {
    // A cloud host's data dir is Cortex's (`cortex`), or empty before its first start; a runner's, or one that can't be
    // told, is no board this command writes to or exports.
    const kind = folderKind(home);
    const choose = (what: string) =>
      new AppError("CONFLICT", `${home} ${what}. Set ${brandEnv("CORTEX_HOME")} to the Cortex data dir you mean.`);
    if (kind === "unclear") throw choose("holds what may be a board's and a runner's");
    const cortex = defaultHomeDir("cortex");
    const cortexThere = folderKind(cortex) === "cortex";
    // A board database of this version alone, with nothing of a runner's: a cloud host's first board, or a runner's
    // store from before the mark. With a Cortex at its default place too, which one is meant isn't for this command.
    if (kind === "runner" && !runnerEvidence(home)) {
      if (cortexThere) throw choose(`may be a runner's folder, and this computer's Cortex is in ${cortex}`);
    } else if (kind === "old-board" || kind === "runner") {
      const what = kind === "old-board" ? "holds the board server's data from before Cortex" : "is a runner's folder";
      // Opening it would upgrade it in place, and Cortex's own folder would be made empty: neither is meant.
      if (!cortexThere) throw choose(`${what}, which this leaves as it is, and there is no Cortex in ${cortex}`);
      dataHome = undefined;
      console.log(`${home} ${what}, which this leaves as it is: using Cortex's, in ${cortex}.`);
    }
  }
  return {
    ...rest,
    [brandEnv("HOME")]: dataHome,
    [brandEnv("SIGN_IN")]: "stand-in",
    [brandEnv("COOKIE_SECRET")]: randomBytes(32).toString("hex"),
  };
}

/** The board a command is about, and its own config. */
interface Target {
  config: Config;
  /** Its name, once the server has a list of boards. */
  name: string | null;
  archived: boolean;
}

/** The board `ref` names by id or name, or the first one. Throws when there is no such board. */
function targetOf(config: Config, ref: string | undefined): Target {
  const boards = boardsOnDisk(config.homeDir) ?? [];
  if (boards.length === 0) {
    if (ref) throw new AppError("NOT_FOUND", `There is no list of boards in ${config.homeDir}: start the server once`);
    return { config, name: null, archived: false };
  }
  const wanted = ref?.trim().toLowerCase();
  const board = wanted
    ? (boards.find((b) => b.id === wanted) ?? boards.find((b) => b.name.toLowerCase() === wanted))
    : boards.find((b) => b.first);
  if (!board) {
    const why = wanted ? `There is no board "${ref!.trim()}" here` : "The first board was deleted, so pass --board";
    throw new AppError("NOT_FOUND", `${why}. The boards: ${boards.map((b) => `"${b.name}"`).join(", ")}`);
  }
  if (board.held) {
    throw new AppError(
      "CONFLICT",
      `The board "${board.name}" is one a bring that was cut short left, which the server takes off again when it starts. Start it, then bring the boards in again.`,
    );
  }
  return {
    config: boardConfig(config, board),
    name: board.name,
    archived: board.archived,
  };
}

function refuseArchived({ name, archived }: Target): void {
  if (!archived) return;
  throw new AppError("CONFLICT", `The board "${name}" is archived. Restore it in Settings, under Boards, first.`);
}

/** The dump to read at `path`: the file, or the dump folder it is or holds (one machine's, in a backup repo). */
function dumpPath(path: string, machine: string | undefined): { path: string; folder: string | null } {
  if (!existsSync(path)) throw new AppError("NOT_FOUND", `${path} does not exist`);
  if (!statSync(path).isDirectory()) {
    if (machine) throw new Error("--machine picks a machine in a backup folder, not a file");
    // A single-file dump carries no images.
    return { path, folder: null };
  }
  const folder = resolveDumpDir(path, machine);
  return { path: folder, folder };
}

// pnpm runs package scripts from the package's folder; INIT_CWD is where the user typed the command.
const fromCwd = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path);

/** Opening a database that isn't there makes an empty one, which would then be the board. */
function requireDatabase({ config, name }: Target): void {
  if (existsSync(config.dbPath)) return;
  if (name === null) throw new AppError("NOT_FOUND", `There is no board in ${config.homeDir}`);
  throw new AppError("NOT_FOUND", `The database of the board "${name}" isn't there: ${config.dbPath}`);
}

function exportBoard(dataDir: string, target: Target, options: { dir?: string; file?: string }): void {
  const { config } = target;
  requireDatabase(target);
  const db = openDatabase(config.dbPath);
  let server: Db | null = null;
  let dump: BoardDump;
  try {
    server = openShared(dataDir, { readOnly: true });
    dump = dumpBoard(db, server ?? db);
  } finally {
    server?.close();
    db.close();
  }
  const tasks = `${dump.tasks.length} task(s)`;
  if (options.file) {
    const file = fromCwd(options.file);
    writeFileSync(file, dumpFileJson(dump));
    console.log(`Exported ${tasks} to ${file}`);
    return;
  }
  const dir = options.dir ? fromCwd(options.dir) : join(config.homeDir, "backup");
  const { written, removed } = writeDumpDir(dir, dump, config.attachmentsDir);
  console.log(`Exported ${tasks} to ${dir} (${written.length} file(s) written, ${removed.length} removed)`);
}

async function importBoard(
  dataDir: string,
  target: Target,
  path: string,
  machine: string | undefined,
  force: boolean,
): Promise<void> {
  const { config } = target;
  const running = await runningServerUrl(dataDir);
  if (running) {
    throw new AppError("CONFLICT", `A server is running on ${dataDir} (${running}). Stop it, then import.`);
  }
  refuseArchived(target);
  const from = dumpPath(fromCwd(path), machine);
  const dump = readDump(from.path);
  if (config.role === "cortex") assertCloudDump(dump);
  // The folder of a board other than the first can be what is missing.
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const result = restoreBoard(config.dbPath, dump, {
    force,
    attachments: { from: from.folder, to: config.attachmentsDir },
  });
  console.log(
    `Restored ${result.counts.tasks ?? 0} task(s) into ${config.dbPath} (backup schema ${result.schemaVersion})`,
  );
  if (result.attachments.copied + result.attachments.missing > 0) {
    console.log(
      `Restored ${result.attachments.copied} image(s); the backup has no file for ${result.attachments.missing}`,
    );
  }
  if (result.previousDb) console.log(`The previous database was kept as ${result.previousDb}`);
  const server = openShared(dataDir, { readOnly: false });
  if (!server) return;
  // The settings, automations and skills are the server's: this board's replace them when it is the only one.
  try {
    if ((boardsOnDisk(dataDir) ?? []).length > 1) {
      console.log("The settings, automations and skills stay as they are: the server's other boards share them");
      return;
    }
    if (result.previousDb) {
      try {
        keepShared(result.previousDb, server);
      } catch {
        // A damaged database is a reason to restore: the settings go into a board of their own beside it instead.
        const apart = `${result.previousDb}-settings`;
        keepShared(apart, server);
        console.log(`It can't be read, so the settings, automations and skills from before were kept as ${apart}`);
      }
    }
    replaceSharedRows(server, sharedRowsIn(upgradeDump(dump)), SHARED_EXPORTED);
  } finally {
    server.close();
  }
}

async function restoreTask(
  dataDir: string,
  target: Target,
  path: string,
  number: TaskNumberValue,
  machine: string | undefined,
  force: boolean,
): Promise<void> {
  const { config } = target;
  const from = dumpPath(fromCwd(path), machine);
  const dump = readDump(from.path);
  const attachmentsFrom = from.folder;
  const running = await runningServerUrl(dataDir);
  if (running) {
    // A running server takes no dump file (m9): it restores from its git backup in Settings.
    throw new AppError(
      "CONFLICT",
      `A server is running on ${dataDir}. Stop it, then restore the task, or restore it from the server's git backup ` +
        "in Settings → Backups → Restore.",
    );
  }
  refuseArchived(target);
  requireDatabase(target);
  const ctx = createContext({ ...config, pollers: false });
  let result: { taskId: string; number: TaskNumberValue };
  try {
    result = ctx.services.backup.restoreTask(dump, number, { force, actor: "user", attachmentsFrom });
  } finally {
    ctx.db.close();
  }
  console.log(
    result.number === number
      ? `Restored task #${number}`
      : `Restored task #${number} as #${result.number} (another task holds #${number})`,
  );
}

async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      file: { type: "string" },
      machine: { type: "string" },
      board: { type: "string" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  const config = loadConfig(offline(env));
  const target = targetOf(config, values.board);
  switch (command) {
    case "export":
      if (values.dir && values.file) throw new Error("Pass --dir or --file, not both");
      return exportBoard(config.homeDir, target, values);
    case "import":
      if (!args[0]) throw new Error(USAGE);
      return importBoard(config.homeDir, target, args[0], values.machine, values.force);
    case "restore-task": {
      // `42`, `#42`, or `E7` for a task a connected machine numbered.
      const ref = parseTaskNumberRef(args[1] ?? "")[0];
      if (!args[0] || !ref || ref.number < 1) throw new Error(USAGE);
      return restoreTask(
        config.homeDir,
        target,
        args[0],
        taskNumberValue({ number: ref.number, numberPrefix: ref.prefix }),
        values.machine,
        values.force,
      );
    }
    default:
      throw new Error(`Unknown command ${command}\n${USAGE}`);
  }
}

/**
 * `pnpm backup` with `argv` as its arguments and `env` as the server's environment. It prints to the console, and
 * resolves to the exit code. The test suite calls it here rather than start a process for each command.
 */
export async function runBackupCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    await main(argv, env);
    return 0;
  } catch (error) {
    console.error(`[${BRAND.id} backup] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Whether node was started on the module at `url`: `entry` is `process.argv[1]`, which may name no file at all. */
export function isEntry(entry: string | undefined, url: string): boolean {
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  process.exitCode = await runBackupCommand(process.argv.slice(2));
}
