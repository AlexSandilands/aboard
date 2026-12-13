/**
 * `pnpm backup`: export the board to JSON and restore it.
 *
 *   pnpm backup export [--dir <folder> | --file <file>]       default: <data dir>/backup
 *   pnpm backup import <folder|file> [--machine <name>] [--force]                 replaces the whole board; the server must be stopped
 *   pnpm backup restore-task <folder|file> <number> [--machine <name>] [--force]  puts one task back; works while the server runs, except a cloud server
 *
 * A folder is a dump (a machine folder, or a flat backup from before machine folders) or a git backup repo, whose
 * machine `--machine` picks (not needed when it holds one).
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ACTOR_HEADER,
  BRAND,
  parseTaskNumberRef,
  taskNumberValue,
  type BoardDump,
  type TaskNumberValue,
} from "@repo/contracts";
import { loadConfig, type Config } from "./config.ts";
import { createContext } from "./context.ts";
import { openDatabase } from "./db/database.ts";
import { AppError } from "./errors.ts";
import { dumpBoard } from "./services/backup/dump.ts";
import { dumpFileJson, readDump, writeDumpDir } from "./services/backup/files.ts";
import { resolveDumpDir } from "./services/backup/repo.ts";
import { assertCloudDump, restoreBoard } from "./services/backup/restore.ts";
import { runningServerUrl } from "./serverFile.ts";

const USAGE = `Usage:
  pnpm backup export [--dir <folder> | --file <file>]
  pnpm backup import <folder|file> [--machine <name>] [--force]
  pnpm backup restore-task <folder|file> <number> [--machine <name>] [--force]

A backup repo with several machines needs --machine: the machine's folder or name.`;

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

function exportBoard(config: Config, options: { dir?: string; file?: string }): void {
  const db = openDatabase(config.dbPath);
  let dump: BoardDump;
  try {
    dump = dumpBoard(db);
  } finally {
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

async function importBoard(config: Config, path: string, machine: string | undefined, force: boolean): Promise<void> {
  const running = await runningServerUrl(config.homeDir);
  if (running) {
    throw new AppError("CONFLICT", `A server is running on ${config.homeDir} (${running}). Stop it, then import.`);
  }
  const from = dumpPath(fromCwd(path), machine);
  const dump = readDump(from.path);
  if (config.role === "cortex") assertCloudDump(dump);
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
}

async function restoreTask(
  config: Config,
  path: string,
  number: TaskNumberValue,
  machine: string | undefined,
  force: boolean,
): Promise<void> {
  const from = dumpPath(fromCwd(path), machine);
  const dump = readDump(from.path);
  const attachmentsFrom = from.folder;
  const running = await runningServerUrl(config.homeDir);
  let result: { taskId: string; number: TaskNumberValue };
  if (running && config.role === "cortex") {
    // It takes a device's credential at its public address only, and this command has neither.
    throw new AppError(
      "CONFLICT",
      `A cloud server is running on ${config.homeDir}. Stop it, then restore the task, or send the backup to it ` +
        "with a device's credential (docs/features/cortex.md).",
    );
  }
  if (running) {
    // Through the server, so open boards update and its database connection isn't bypassed.
    const res = await fetch(`${running}/api/backup/restore-task`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACTOR_HEADER]: "user",
        ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
      },
      body: JSON.stringify({ dump, number, force, attachmentsFrom }),
    });
    const body = (await res.json()) as { error?: { message: string } } & typeof result;
    if (!res.ok) throw new Error(body.error?.message ?? `The server answered ${res.status}`);
    result = body;
  } else {
    const ctx = createContext({ ...config, pollers: false });
    try {
      result = ctx.services.backup.restoreTask(dump, number, { force, actor: "user", attachmentsFrom });
    } finally {
      ctx.db.close();
    }
  }
  console.log(
    result.number === number
      ? `Restored task #${number}`
      : `Restored task #${number} as #${result.number} (another task holds #${number})`,
  );
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      file: { type: "string" },
      machine: { type: "string" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  const config = loadConfig();
  switch (command) {
    case "export":
      if (values.dir && values.file) throw new Error("Pass --dir or --file, not both");
      return exportBoard(config, values);
    case "import":
      if (!args[0]) throw new Error(USAGE);
      return importBoard(config, args[0], values.machine, values.force);
    case "restore-task": {
      // `42`, `#42`, or `E7` for a task a connected machine numbered.
      const ref = parseTaskNumberRef(args[1] ?? "")[0];
      if (!args[0] || !ref || ref.number < 1) throw new Error(USAGE);
      return restoreTask(
        config,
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

try {
  await main();
} catch (error) {
  console.error(`[${BRAND.id} backup] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
