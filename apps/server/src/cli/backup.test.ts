import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  BOARDS_PATH,
  BRAND,
  brandEnv,
  SERVICE_SWITCHES_FILE,
  type AppSettings,
  type BoardSnapshot,
  type Health,
} from "@repo/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isEntry, runBackupCommand } from "./backup.ts";
import { openDatabase } from "../db/database.ts";
import { startServer } from "../server.ts";
import { writeServerFile } from "../serverFile.ts";
import { withoutProcesses } from "../test/harness.ts";
import { LOCAL_SIGN_IN, serverConfig } from "../test/serverConfig.ts";
import { boardsServer, stopServers } from "../test/boards.ts";
import { releasedRunner } from "../test/releasedRunner.ts";
import { removeFolder } from "../test/removeFolder.ts";

// `pnpm backup`, in this process and once as one, beside a cloud server on the same data dir.

const CLI = fileURLToPath(new URL("./backup.ts", import.meta.url));
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "backup-cli-test-"));
});
afterEach(async () => {
  // Windows removes no folder with a database open in it.
  await stopServers();
  await removeFolder(home);
});

function backup(...args: string[]): Promise<{ code: number | null; out: string }> {
  // No SIGN_IN: a cloud host's sign-in is the server's business, and the command serves nothing.
  return backupWith({ [brandEnv("ROLE")]: "cortex", [brandEnv("HOME")]: home }, ...args);
}

/** `pnpm backup` in this process, as it runs with `env` beside the test's home: what it printed, and its exit code. */
async function backupWith(
  env: Record<string, string>,
  ...args: string[]
): Promise<{ code: number | null; out: string }> {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith(brandEnv("")));
  // homedir() is the user's own home otherwise, where Cortex's default folder is.
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const lines: string[] = [];
  const print = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  const log = vi.spyOn(console, "log").mockImplementation(print);
  const error = vi.spyOn(console, "error").mockImplementation(print);
  try {
    const code = await runBackupCommand(args, { ...Object.fromEntries(kept), HOME: home, USERPROFILE: home, ...env });
    return { code, out: lines.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
    vi.unstubAllEnvs();
  }
}

/** `pnpm backup` as the process it is, which the command line starts. */
function backupProcess(...args: string[]): Promise<{ code: number | null; out: string }> {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith(brandEnv("")));
  const env = { [brandEnv("ROLE")]: "cortex", [brandEnv("HOME")]: home };
  const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
    env: { ...Object.fromEntries(kept), HOME: home, USERPROFILE: home, ...env },
    stdio: "pipe",
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

it("runs as a process: says what it did, and exits 1 with the reason when it can't", { timeout: 120_000 }, async () => {
  boardIn(home, "Work");
  const dump = join(home, "dump.json");
  const done = await backupProcess("export", "--file", dump);
  expect(done).toMatchObject({ code: 0, out: expect.stringContaining("Exported 1 task(s)") });
  expect(readFileSync(dump, "utf8")).toContain("Work");
  const refused = await backupProcess("restore-task", dump, "9");
  expect(refused.code).toBe(1);
  expect(refused.out).toContain(`[${BRAND.id} backup] Task #9 is not in this backup`);
});

/** A board's database in `dir` with one task, at `migrateTo` or the newest. */
function boardIn(dir: string, title: string, migrateTo?: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "data.sqlite");
  const db = openDatabase(path, migrateTo ? { migrateTo } : {});
  const at = "2026-11-01T00:00:00.000Z";
  db.prepare("INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'App', 'a', ?, ?)").run(
    at,
    at,
  );
  db.prepare(
    `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
     VALUES ('t', 1, 'p', ?, 'backlog', 'a', 'user', ?, ?, ?)`,
  ).run(title, at, at, at);
  db.close();
  return path;
}

it("is about this computer's Cortex, never the board server's data from before it", { timeout: 120_000 }, async () => {
  const old = join(home, "old");
  const live = join(home, "live");
  const oldDb = boardIn(old, "Old work", "069_sail_fleet_logbook_values");
  const before = readFileSync(oldDb);
  boardIn(live, "Live work");
  const dump = join(home, "dump.json");
  // An old install's HOME, as the launcher reads it: Cortex's data is CORTEX_HOME's, and the old folder is only read.
  const both = await backupWith({ [brandEnv("HOME")]: old, [brandEnv("CORTEX_HOME")]: live }, "export", "--file", dump);
  expect(both.out).toContain("Exported 1 task(s)");
  expect(readFileSync(dump, "utf8")).toContain("Live work");
  expect(readFileSync(oldDb).equals(before)).toBe(true);
  rmSync(dump);
  expect((await backupWith({ [brandEnv("CORTEX_HOME")]: live }, "export", "--file", dump)).out).toContain(
    "Exported 1 task(s)",
  );
  expect(readFileSync(dump, "utf8")).toContain("Live work");
  // Read-only: no cookie secret is made for a server that isn't started.
  expect(existsSync(join(live, "cookie-secret.json"))).toBe(false);
  expect(existsSync(join(old, "cookie-secret.json"))).toBe(false);

  // A background service's HOME may name its runner's folder: that is never the board, with CORTEX_HOME or without.
  const runner = join(home, "runner");
  boardIn(runner, "Runner work");
  writeFileSync(join(runner, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: true }));
  rmSync(dump);
  const service = await backupWith(
    { [brandEnv("HOME")]: runner, [brandEnv("CORTEX_HOME")]: live },
    "export",
    "--file",
    dump,
  );
  expect(service.out).toContain("Exported 1 task(s)");
  expect(readFileSync(dump, "utf8")).toContain("Live work");
  const alone = await backupWith({ [brandEnv("HOME")]: runner }, "export", "--file", dump);
  expect(alone.out).toContain("is a runner's folder");
  expect(alone.out).not.toContain("Exported");

  // Where there is no board, none is made to export.
  const empty = join(home, "empty");
  const none = await backupWith({ [brandEnv("HOME")]: empty }, "export", "--file", dump);
  expect(none.code).toBe(1);
  expect(none.out).toContain(`There is no board in ${empty}`);
  expect(existsSync(join(empty, "data.sqlite"))).toBe(false);
});

it(
  "writes nothing into a board a bring that was cut short left, which the next start takes off",
  { timeout: 120_000 },
  async () => {
    const s = await boardsServer({ homeDir: home, dbPath: join(home, "data.sqlite"), signIn: LOCAL_SIGN_IN });
    const personal = await s.add("Personal");
    await s.stop();
    // As a stop part way through a bring leaves it.
    const server = new DatabaseSync(join(home, "server.sqlite"));
    server
      .prepare("INSERT INTO settings (key, value_json) VALUES ('boardsBringing', ?)")
      .run(JSON.stringify({ at: "2026-12-01T00:00:00.000Z", boards: [{ id: personal.id, name: "Personal" }] }));
    server.close();
    const dump = join(home, "dump.json");
    expect((await backup("export", "--file", dump)).code).toBe(0);
    for (const command of [
      ["import", dump, "--board", "Personal", "--force"],
      ["restore-task", dump, "1", "--board", "Personal", "--force"],
      ["export", "--file", join(home, "held.json"), "--board", "Personal"],
    ]) {
      const refused = await backup(...command);
      expect(refused.code).toBe(1);
      expect(refused.out).toContain("cut short");
    }
    expect(readdirSync(personal.folder)).not.toContain(expect.stringContaining("before-restore"));
  },
);

it(
  "exports this computer's Cortex, not a runner's folder HOME names, with nothing but what the runner left there",
  { timeout: 120_000 },
  async () => {
    // A runner of this version, started and stopped, never joined: its database and what it wrote itself.
    const runnerHome = join(home, "runner");
    mkdirSync(runnerHome);
    const runner = await startServer(
      serverConfig({ role: "runner", homeDir: runnerHome }),
      withoutProcesses({ log: { warn: () => {}, info: () => {} } }),
    );
    const runnerCtx = runner.contexts()[0]!;
    runnerCtx.services.tasks.create({ title: "The runner's own", projectId: runnerCtx.services.projects.general().id });
    await runner.close();
    expect(readdirSync(runnerHome)).not.toContain(SERVICE_SWITCHES_FILE);
    // This computer's Cortex at its default place, with a task.
    const cortexHome = join(home, `.${BRAND.id}-cortex`);
    mkdirSync(cortexHome);
    const s = await boardsServer({
      homeDir: cortexHome,
      dbPath: join(cortexHome, "data.sqlite"),
      signIn: LOCAL_SIGN_IN,
    });
    const { generalProjectId } = await s.json<BoardSnapshot>("/api/board");
    await s.json("/api/tasks", { method: "POST", json: { title: "On Cortex", projectId: generalProjectId } });
    await s.stop();

    const dump = join(home, "dump.json");
    const done = await backupWith({ [brandEnv("HOME")]: runnerHome }, "export", "--file", dump);
    expect(done.out).toContain("is a runner's folder");
    expect(done.out).toContain("Exported 1 task(s)");
    const exported = readFileSync(dump, "utf8");
    expect(exported).toContain("On Cortex");
    expect(exported).not.toContain("The runner's own");

    // A board database alone, with no mark, beside that Cortex: which one is meant is asked, not guessed.
    const lone = join(home, "lone");
    boardIn(lone, "Lone work");
    const asked = await backupWith({ [brandEnv("HOME")]: lone }, "export", "--file", join(home, "lone.json"));
    expect(asked.code).toBe(1);
    expect(asked.out).toContain(brandEnv("CORTEX_HOME"));
    expect(existsSync(join(home, "lone.json"))).toBe(false);
  },
);

it(
  "never opens a released runner HOME names, with no Cortex at its default place: each command refuses, and says what to set",
  { timeout: 120_000 },
  async () => {
    // A dump to import and restore from, of a board elsewhere.
    const live = join(home, "live");
    boardIn(live, "Live work");
    const dump = join(home, "dump.json");
    expect((await backupWith({ [brandEnv("CORTEX_HOME")]: live }, "export", "--file", dump)).code).toBe(0);
    for (const layout of [{ paired: true }, { paired: false, unpaired: true }]) {
      const runnerHome = join(home, `released-${layout.paired}`);
      releasedRunner(runnerHome, layout);
      const before = readFileSync(join(runnerHome, "data.sqlite"));
      const files = readdirSync(runnerHome).sort();
      const out = join(home, `out-${layout.paired}.json`);
      for (const command of [
        ["export", "--file", out],
        ["import", dump, "--force"],
        ["restore-task", dump, "1", "--force"],
      ]) {
        const refused = await backupWith({ [brandEnv("HOME")]: runnerHome }, ...command);
        expect(refused.code).toBe(1);
        expect(refused.out).toContain("is a runner's folder");
        expect(refused.out).toContain(`no Cortex in ${join(home, `.${BRAND.id}-cortex`)}`);
        expect(refused.out).toContain(brandEnv("CORTEX_HOME"));
      }
      // Not upgraded, nothing written beside it, no dump of it, and no Cortex made at the default place.
      expect(readFileSync(join(runnerHome, "data.sqlite")).equals(before)).toBe(true);
      expect(readdirSync(runnerHome).sort()).toEqual(files);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(join(home, `.${BRAND.id}-cortex`))).toBe(false);
    }
  },
);

it("restores a task of a cloud server only while it is stopped, and says so", { timeout: 120_000 }, async () => {
  openDatabase(join(home, "data.sqlite")).close();
  const dump = join(home, "dump.json");
  expect((await backup("export", "--file", dump)).code).toBe(0);

  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const health: Health = { ok: true, id: BRAND.id, version: BRAND.version, role: "cortex" };
    res.setHeader("content-type", "application/json").end(JSON.stringify(health));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeServerFile(home, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    const refused = await backup("restore-task", dump, "1");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("Stop it, then restore the task");
    // No route takes a dump file now (m9): the running server restores from Settings.
    expect(refused.out).toContain("in Settings, under Backups");
    expect(refused.out).not.toContain("credential");
    expect(asked).toEqual(["/api/health"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Stopped, it gets as far as the backup, which holds no such task.
  const stopped = await backup("restore-task", dump, "1");
  expect(stopped.out).toContain("Task #1 is not in this backup");
});

it("is about the first board, running or not, unless it is told another", { timeout: 120_000 }, async () => {
  // Its sign-in is this computer's, so the test's requests need no credential.
  const s = await boardsServer({ homeDir: home, dbPath: join(home, "data.sqlite"), signIn: LOCAL_SIGN_IN });
  const personal = await s.add("Personal");
  const { generalProjectId } = await s.json<BoardSnapshot>(`/b/${personal.id}/api/board`);
  await s.json(`/b/${personal.id}/api/tasks`, {
    method: "POST",
    json: { title: "Home", projectId: generalProjectId },
  });
  const [main] = await s.list();
  // A bare address is the other board's from here on.
  await s.request(`${BOARDS_PATH}/${main!.id}/archive`, { method: "POST" });
  const dump = join(home, "dump.json");
  expect((await backup("export", "--file", dump, "--board", "personal")).out).toContain("Exported 1 task(s)");
  expect((await backup("export", "--dir", join(home, "main"))).out).toContain("Exported 0 task(s)");
  const restore = (...more: string[]) => backup("restore-task", dump, "1", "--force", ...more);
  // A running Cortex takes a restored task only from a device, whichever board it is for.
  expect((await restore("--board", personal.id)).out).toContain("A server is running");

  await s.stop();
  const archived = 'The board "Main" is archived';
  expect((await restore()).out).toContain(archived);
  expect((await restore("--board", personal.id)).out).toContain("Restored task #1");
  expect((await restore("--board", "Nope")).out).toContain(
    'There is no board "Nope" here. The boards: "Main", "Personal"',
  );
  expect((await restore("--board", "Personal")).out).toContain("Restored task #1");
  // A database that isn't there isn't made by looking at it.
  rmSync(personal.folder, { recursive: true });
  expect((await backup("export", "--file", dump, "--board", "Personal")).out).toContain("isn't there");
  expect((await restore("--board", "Personal")).out).toContain("isn't there");
  expect(existsSync(personal.folder)).toBe(false);
  // Bringing the whole board back is what makes it again.
  expect((await backup("import", dump, "--board", "Personal")).out).toContain("Restored 1 task(s)");
});

it(
  "exports what the boards share with each, and an import replaces it only on a server with no other board",
  { timeout: 120_000 },
  async () => {
    const config = { homeDir: home, dbPath: join(home, "data.sqlite"), signIn: LOCAL_SIGN_IN };
    const days = async (s: Awaited<ReturnType<typeof boardsServer>>, value?: number) =>
      (
        await s.json<AppSettings>(
          "/api/settings",
          value === undefined ? {} : { method: "PATCH", json: { trashRetentionDays: value } },
        )
      ).trashRetentionDays;
    const dump = join(home, "dump.json");
    const first = await boardsServer(config);
    await days(first, 3);
    expect((await backup("export", "--file", dump)).code).toBe(0);
    await days(first, 30);
    await first.stop();
    const alone = await backup("import", dump, "--force");
    expect(alone.out).toContain("Restored 0 task(s)");
    expect(alone.out).not.toContain("stay as they are");
    const kept = /kept as (.*before-restore.*)$/m.exec(alone.out)![1]!;
    const copy = openDatabase(kept);
    expect(copy.prepare("SELECT value_json FROM settings WHERE key = 'trashRetentionDays'").get()).toEqual({
      value_json: "30",
    });
    copy.close();

    const second = await boardsServer(config);
    expect(await days(second)).toBe(3);
    await days(second, 14);
    await second.add("Personal");
    await second.stop();
    expect((await backup("import", dump, "--force")).out).toContain(
      "The settings, automations and skills stay as they are",
    );
    expect(await days(await boardsServer(config))).toBe(14);
  },
);

it(
  "brings the settings back over a database that can't be read, and keeps those from before in one of their own",
  { timeout: 120_000 },
  async () => {
    const config = { homeDir: home, dbPath: join(home, "data.sqlite"), signIn: LOCAL_SIGN_IN };
    const setDays = (s: Awaited<ReturnType<typeof boardsServer>>, days: number) =>
      s.json("/api/settings", { method: "PATCH", json: { trashRetentionDays: days } });
    const dump = join(home, "dump.json");
    const first = await boardsServer(config);
    await setDays(first, 3);
    expect((await backup("export", "--file", dump)).code).toBe(0);
    await setDays(first, 90);
    await first.stop();
    for (const end of ["-wal", "-shm"]) rmSync(`${config.dbPath}${end}`, { force: true });
    writeFileSync(config.dbPath, "not a database, but long enough to be read as the header of one: ".repeat(20));

    // Named as Cortex's own: a folder with a database nobody can read isn't known for one otherwise.
    const done = await backupWith({ [brandEnv("CORTEX_HOME")]: home }, "import", dump, "--force");
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining("Restored 0 task(s)") });
    const apart = /settings, automations and skills from before were kept as (.*)$/m.exec(done.out)![1]!;
    const copy = openDatabase(apart);
    expect(copy.prepare("SELECT value_json FROM settings WHERE key = 'trashRetentionDays'").get()).toEqual({
      value_json: "90",
    });
    copy.close();
    const again = await boardsServer(config);
    expect((await again.json<AppSettings>("/api/settings")).trashRetentionDays).toBe(3);
  },
);

it("runs as the program only when node was started on it, and an argument that is no file is not it", () => {
  const self = fileURLToPath(new URL("./backup.ts", import.meta.url));
  expect(isEntry(self, import.meta.url)).toBe(false);
  expect(isEntry(self, new URL("./backup.ts", import.meta.url).href)).toBe(true);
  // `node -e '…' -- missing` leaves argv[1] a word that names no file: importing the module must not throw.
  expect(isEntry("nonexistent-arg", new URL("./backup.ts", import.meta.url).href)).toBe(false);
  expect(isEntry(undefined, new URL("./backup.ts", import.meta.url).href)).toBe(false);
});
