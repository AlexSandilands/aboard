import { createInterface } from "node:readline/promises";
import {
  LOCAL_MIGRATION_PATH,
  MIGRATION_KEEPS,
  MOVE_ALLOWED_PATH,
  MigrationPreview,
  MigrationView,
  NOT_MIGRATED,
  SERVER_LAUNCHER_NAME,
  StartedMigration,
  brandEnv,
  isMigrationOver,
  migratedMachineLine,
  migrationProjectLine,
  migrationStageLine,
  type MigrationView as View,
} from "@repo/contracts";
import { z } from "zod";
import { defaultHomeDir } from "./config.ts";
import { runningServer } from "./serverFile.ts";

// `<id>-server migrate`: moves every board of this computer's old board server into Cortex, for a computer without the
// desktop app (docs/features/board-moves.md#migrating-into-cortex). The old server does the work, as its Settings
// screen would have it do: this only calls it, as that screen does, and follows it. The owner's yes is given in a
// browser signed in to Cortex; one on another device ends on this computer's address, which it can't open, and that
// address is pasted here instead.

export const MIGRATE_USAGE = `Usage:
  ${SERVER_LAUNCHER_NAME} migrate <cortex-url> [--yes]   move every board of this computer's board server into Cortex
  ${SERVER_LAUNCHER_NAME} migrate status                 where the migration stands
  ${SERVER_LAUNCHER_NAME} migrate cancel                 stop it: the boards not on Cortex yet run here again
  ${SERVER_LAUNCHER_NAME} migrate machines               point the machines that weren't reached at Cortex again
  ${SERVER_LAUNCHER_NAME} migrate remove-old [--yes]     delete the old copies here, once you have checked Cortex
The board server must be running (${brandEnv("BOARD_HOME")}: its data folder).`;

export interface MigrateDeps {
  out: (line: string) => void;
  /** Asks at the terminal; null when there is none to ask at. Aborting `signal` stops asking. */
  ask: ((question: string, signal?: AbortSignal) => Promise<string>) | null;
  /** The data folder of this computer's board server. */
  boardHome: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}

class MigrateError extends Error {}

const ErrorBody = z.object({ error: z.union([z.string(), z.object({ message: z.string() })]) });

/** The old server's API, called as its own page calls it: the Origin it checks is its own. */
function client(url: string, deps: MigrateDeps) {
  return async <T>(path: string, schema: z.ZodType<T>, init: { method?: string; json?: unknown } = {}): Promise<T> => {
    const res = await deps.fetch(`${url}${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: url,
        ...(init.json === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error = ErrorBody.safeParse(body);
      const message = error.success
        ? typeof error.data.error === "string"
          ? error.data.error
          : error.data.error.message
        : `The board server answered ${res.status}`;
      throw new MigrateError(message);
    }
    return schema.parse(body);
  };
}

const Current = z.object({ migration: MigrationView.nullable() });

function printPreview(preview: MigrationPreview, out: MigrateDeps["out"]): void {
  for (const board of preview.boards) {
    const { counts } = board;
    out(`${board.board.name}: ${counts.tasks} tasks in ${counts.projects} projects, ${counts.images} images`);
    for (const project of board.projects) out(`  ${migrationProjectLine(project)}`);
    if (counts.machineNumbered > 0) {
      out(
        `  ${counts.machineNumbered} tasks numbered on a machine (#E7) get numbers of the board; the old ones still find them`,
      );
    }
    if (board.held.length > 0) out(`  Taken back from their machines first: ${board.held.join("; ")}`);
    for (const refusal of board.refusals.filter((r) => r.kind !== "held")) {
      out(`  ! ${refusal.message}`);
      for (const item of refusal.items) out(`    ${item}`);
    }
  }
  if (preview.archived.length > 0)
    out(`Staying here: ${preview.archived.join(", ")}. Restore an archived board first to bring it too.`);
  const machines = preview.machines.filter((m) => m.reach !== "own");
  if (machines.length > 0) {
    out(
      `Machines, told to join Cortex: ${machines
        .map((m) => `${m.name}${m.reach === "unreachable" ? " (not connected: you connect it by hand)" : ""}`)
        .join(", ")}`,
    );
  }
  out(`Kept too: ${MIGRATION_KEEPS.join("; ")}.`);
  out(`Left behind: ${NOT_MIGRATED.join("; ")}.`);
}

/** Prints what changed since `last`, and returns what it printed for. */
function printProgress(migration: View, last: string | null, out: MigrateDeps["out"]): string {
  const lines = [
    migrationStageLine(migration),
    ...migration.boards.map((b) => {
      const progress = b.stage === "copying" && b.progress ? ` ${b.progress.done}/${b.progress.total}` : "";
      return `  ${b.boardName ?? "A board"}: ${b.stage}${progress}${b.error ? `: ${b.error}` : ""}`;
    }),
  ];
  const now = lines.join("\n");
  if (now !== last) for (const line of lines) out(line);
  return now;
}

function printResult(migration: View, deps: MigrateDeps): void {
  if (migration.error) deps.out(migration.error);
  for (const board of migration.boards) {
    if (board.newBoard) deps.out(`${board.newBoard.name}: ${board.newBoard.url}`);
    for (const line of board.checkouts)
      deps.out(`  Choose this folder again on Cortex, on this computer's machine under Projects: ${line}`);
  }
  for (const machine of migration.machines) deps.out(migratedMachineLine(machine));
  if (isMigrationOver(migration.stage) && migration.oldBoards.length > 0) {
    deps.out(
      `The old boards stay here, archived and read-only, in ${deps.boardHome}. Once you have checked them on Cortex: ` +
        `\`${SERVER_LAUNCHER_NAME} migrate remove-old\`.`,
    );
  }
}

async function follow(call: ReturnType<typeof client>, deps: MigrateDeps): Promise<View> {
  let last: string | null = null;
  for (;;) {
    const { migration } = await call(`${LOCAL_MIGRATION_PATH}/current`, Current);
    if (!migration) throw new MigrateError("No migration is under way.");
    last = printProgress(migration, last, deps.out);
    if (isMigrationOver(migration.stage) || migration.stage === "allowing") return migration;
    await deps.sleep(1000);
  }
}

/** The address the owner's browser ended on, as pasted: only the board server's own return address is sent on. */
function allowedAddress(pasted: string): string | null {
  try {
    const url = new URL(pasted.trim());
    return url.pathname === MOVE_ALLOWED_PATH && url.searchParams.has("state") ? url.search : null;
  } catch {
    return null;
  }
}

async function start(url: string, cortexUrl: string, yes: boolean, deps: MigrateDeps): Promise<number> {
  const call = client(url, deps);
  const { migration: current } = await call(`${LOCAL_MIGRATION_PATH}/current`, Current);
  if (current && !isMigrationOver(current.stage) && current.stage !== "allowing") {
    deps.out("A migration is under way already; following it.");
    const ended = await follow(call, deps);
    printResult(ended, deps);
    return ended.stage === "done" ? 0 : 1;
  }
  const preview = await call(`${LOCAL_MIGRATION_PATH}/preview`, MigrationPreview);
  if (preview.boards.length === 0) throw new MigrateError("No board runs here, so there is nothing to migrate.");
  deps.out(`Into ${cortexUrl}, from ${preview.dataDir}:`);
  printPreview(preview, deps.out);
  if (preview.boards.some((b) => b.refusals.some((r) => r.kind !== "held"))) {
    throw new MigrateError("Nothing was changed. Deal with what is marked !, then run this again.");
  }
  if (!yes) {
    if (!deps.ask) throw new MigrateError(`There's no terminal to ask at: add --yes to go ahead.\n\n${MIGRATE_USAGE}`);
    const answer = (await deps.ask("Each board is turned off here while it moves. Go ahead? [y/N] ")).trim();
    if (!/^y(es)?$/i.test(answer)) {
      deps.out("Nothing was changed.");
      return 1;
    }
  }
  const started = await call(LOCAL_MIGRATION_PATH, StartedMigration, { method: "POST", json: { cortexUrl } });
  deps.out("");
  deps.out("Open this in a browser signed in to Cortex as its owner, and allow the migration within ten minutes:");
  deps.out(`  ${started.allowUrl}`);
  if (deps.ask) {
    deps.out(
      "A browser on this computer comes back here by itself. One on another device ends on an address it can't open: " +
        "copy that address and paste it here.",
    );
  }
  let migration = await waitForYes(call, url, deps);
  if (migration.stage === "allowing") throw new MigrateError("The migration wasn't allowed.");
  migration = await follow(call, deps);
  printResult(migration, deps);
  return migration.stage === "done" ? 0 : 1;
}

/** Until the owner's yes reaches the server: by the browser on this computer, or pasted here. */
async function waitForYes(call: ReturnType<typeof client>, url: string, deps: MigrateDeps): Promise<View> {
  const deadline = Date.now() + 11 * 60_000;
  const asking = new AbortController();
  const ask = () => deps.ask!("Address (or Enter to wait): ", asking.signal).catch(() => "");
  let pasted: Promise<string> | null = deps.ask ? ask() : null;
  try {
    return await waiting();
  } finally {
    asking.abort();
  }

  async function waiting(): Promise<View> {
    for (;;) {
      const { migration } = await call(`${LOCAL_MIGRATION_PATH}/current`, Current);
      if (!migration) throw new MigrateError("The migration is gone.");
      if (migration.stage !== "allowing" || Date.now() > deadline) return migration;
      if (pasted) {
        const line = await Promise.race([pasted, deps.sleep(1000).then(() => null)]);
        if (line === null) continue;
        pasted = null;
        const search = line.trim() ? allowedAddress(line) : null;
        if (line.trim() && !search) {
          deps.out(`That isn't the address the browser ended on (it ends in ${MOVE_ALLOWED_PATH}?…).`);
          pasted = ask();
          continue;
        }
        if (search) {
          // The browser's own visit, made from here: a navigation, with no Origin.
          const res = await deps.fetch(`${url}${MOVE_ALLOWED_PATH}${search}`, { redirect: "manual" });
          if (!res.ok) deps.out(`The board server didn't take it (${res.status}).`);
        }
        continue;
      }
      await deps.sleep(1000);
    }
  }
}

/** Runs a `migrate` command against this computer's board server and returns the exit code. */
export async function runMigrateCommand(args: readonly string[], deps: MigrateDeps = defaultDeps()): Promise<number> {
  const [command, ...rest] = args;
  const flags = rest.filter((a) => a.startsWith("--"));
  const words = rest.filter((a) => !a.startsWith("--"));
  if (!command || words.length > 0 || flags.some((f) => f !== "--yes")) {
    deps.out(MIGRATE_USAGE);
    return 2;
  }
  try {
    const running = await runningServer(deps.boardHome);
    if (!running) {
      throw new MigrateError(
        `No board server runs on ${deps.boardHome}. Start it first: \`${SERVER_LAUNCHER_NAME}\`, or ` +
          `\`${SERVER_LAUNCHER_NAME} service server on\` where it runs as a service.`,
      );
    }
    if (running.health.role === "cortex") throw new MigrateError(`${running.url} is a Cortex: it doesn't migrate.`);
    const call = client(running.url, deps);
    switch (command) {
      case "status": {
        const { migration } = await call(`${LOCAL_MIGRATION_PATH}/current`, Current);
        if (!migration) {
          deps.out("No migration has run here.");
          return 0;
        }
        printProgress(migration, null, deps.out);
        printResult(migration, deps);
        return 0;
      }
      case "cancel":
        printProgress(await call(`${LOCAL_MIGRATION_PATH}/cancel`, MigrationView, { method: "POST" }), null, deps.out);
        return 0;
      case "machines": {
        const migration = await call(`${LOCAL_MIGRATION_PATH}/machines`, MigrationView, { method: "POST" });
        for (const machine of migration.machines) deps.out(migratedMachineLine(machine));
        return 0;
      }
      case "remove-old": {
        if (!flags.includes("--yes")) {
          // It deletes for good: with nobody to ask, only --yes says to.
          if (!deps.ask) throw new MigrateError("There's no terminal to ask at: add --yes to delete the old copies.");
          const answer = await deps.ask(`Delete the old copies of the boards on Cortex, in ${deps.boardHome}? [y/N] `);
          if (!/^y(es)?$/i.test(answer.trim())) {
            deps.out("Nothing was deleted.");
            return 1;
          }
        }
        await call(`${LOCAL_MIGRATION_PATH}/remove-old`, MigrationView, { method: "POST" });
        deps.out("The old copies are deleted.");
        return 0;
      }
      default:
        if (!/^https?:\/\//i.test(command)) {
          deps.out(MIGRATE_USAGE);
          return 2;
        }
        return await start(running.url, command.replace(/\/+$/, ""), flags.includes("--yes"), deps);
    }
  } catch (error) {
    if (!(error instanceof MigrateError)) throw error;
    deps.out(error.message);
    return 1;
  }
}

function defaultDeps(): MigrateDeps {
  return {
    out: (line) => console.log(line),
    ask: process.stdin.isTTY
      ? async (question, signal) => {
          const prompt = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await prompt.question(question, signal ? { signal } : {});
          } finally {
            prompt.close();
          }
        }
      : null,
    boardHome: process.env[brandEnv("BOARD_HOME")] ?? defaultHomeDir("board"),
    fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
