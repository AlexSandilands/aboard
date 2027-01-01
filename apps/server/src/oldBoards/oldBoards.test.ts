import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CORTEX_BUSY_PATH,
  type CortexBusyReply,
  BOARD_FILES_PATH,
  BOARD_FILE_LEFT_OUT_HEADER,
  BOARD_FILE_MAX_BYTES,
  BRAND,
  MOVE_PART_BYTES,
  brandEnv,
  OLD_BOARDS_PATH,
  PROJECT_MOVES_PATH,
  SAIL_START_PLANNED,
  SERVICE_SWITCHES_FILE,
  isUnapproved,
  localCortexEnv,
  normalizeWorkspaceKey,
  type BoardFilesView,
  type BoardUpload,
  type BroughtBoards,
  type OldBoardsView,
  type BoardFileHeader,
} from "@repo/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, serviceConfigs } from "../config.ts";
import { openDatabase, migrationNames } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { defaultRunGit } from "../integrations/backup/backup.ts";
import { dumpBoard } from "../services/backup/dump.ts";
import { restoreBoardLive } from "../services/backup/restore.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../test/harness.ts";
import { computer, onFreePort, ownerBrowser, PNG, type MovingContext } from "../test/moves.ts";
import { startServer } from "../server.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { addBoardTask, addUnsentChange, projectOnlyBoard, RELEASED, releasedRunner } from "../test/releasedRunner.ts";
import { exportOldFolder, reportLines } from "./cli.ts";
import { boardFileStream, readBoardFile, writeBoardFile } from "./file.ts";
import { readOldFolder } from "./folder.ts";
import { oldBoardDirOf } from "./service.ts";
import { BringCrash } from "./bring.ts";
import { boardConfig, boardFolder } from "../boards/folders.ts";
import { AppError } from "../errors.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { DISK_TEST_TIMEOUT, PROCESS_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { removeFolder } from "../test/removeFolder.ts";

// Bringing an old board server's boards into Cortex by reading its data folder, and board files (#410): the folder is
// written by a real board server, then read with that server stopped.

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
  // Before the folders go: Windows removes none with a file open, and `onTestFinished` runs only after this.
  for (const db of databases.splice(0)) db.close();
  for (const dir of copies.splice(0)) await removeFolder(dir);
});

const AT = "2026-11-01T10:00:00.000Z";
/** The old folder's task that a machine held, as the reader names it. */
const heldByEngine = {
  task: expect.stringMatching(/^#\d+$/) as string,
  title: "On the engine",
  machine: "engine",
  prefix: "E",
  since: "2026-11-01",
};
// No maintenance in the background: it would write in the old folder while a test hashes it.
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd, stdio: "ignore" });

const count = (ctx: MovingContext, table: string): number =>
  (ctx.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Every file under `dir` with its hash: the old folder must be the same after it was read. */
function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(path, createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  return files;
}

/** History a board keeps beside its tasks: Sail's runs, the inbox, an approval the owner gave. */
function history(ctx: MovingContext, taskId: string, projectId: string) {
  ctx.db
    .prepare(
      `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, created_at, updated_at)
       VALUES (?, 'start-planned', ?, ?, ?, 'succeeded', 'started it', ?, ?)`,
    )
    .run(randomUUID(), taskId, projectId, `start:${taskId}`, AT, AT);
  ctx.db
    .prepare(
      `INSERT INTO notifications (id, kind, task_id, title, body, dedupe_key, created_at)
       VALUES (?, 'review', ?, 'Ready for review', 'It is', ?, ?)`,
    )
    .run(randomUUID(), taskId, `review:${taskId}`, AT);
  ctx.db.prepare("UPDATE tasks SET approval_json = ? WHERE id = ?").run(
    JSON.stringify({
      how: "spoken",
      by: null,
      at: AT,
      content: null,
      place: null,
      drifted: false,
      begun: false,
    }),
    taskId,
  );
  ctx.services.approvals.seal();
}

/** Two threads as an old board server kept them: the title in what its poll read, and a label only where one was given. */
function threads(ctx: MovingContext, taskId: string) {
  const add = (threadId: string, title: string, label: string | null) => {
    const { id } = ctx.services.links.add(taskId, { t3Thread: { environmentId: "env", threadId } }, "agent");
    ctx.db
      .prepare("UPDATE task_links SET label = ?, snapshot_json = ?, synced_at = ? WHERE id = ?")
      .run(label, JSON.stringify({ title, status: "idle" }), AT, id);
  };
  add("th-1", "Ship the thing", null);
  add("th-2", "Ship it again", "Review of #1");
}

/**
 * Gives a project the folder an old board server kept it by. Its database is the one a Cortex writes; only Cortex
 * refuses a project a folder, so the test writes it as the old server did.
 */
function inFolder(ctx: MovingContext, projectId: string, folder: string) {
  ctx.db
    .prepare("UPDATE projects SET workspace_root = ?, workspace_key = ? WHERE id = ?")
    .run(folder, normalizeWorkspaceKey(folder), projectId);
}

/** What the old board held: a project in a folder, with an epic, a task with a plan and an image, and a note. */
function seed(ctx: MovingContext) {
  const folder = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-project-`));
  const project = ctx.services.projects.create({
    title: "App",
    repository: "github.com/acme/app",
  });
  inFolder(ctx, project.id, folder);
  const general = ctx.services.projects.create({ title: "Notes" });
  const epic = ctx.services.tasks.create({
    projectId: project.id,
    title: "Big thing",
    kind: "epic",
  });
  const task = ctx.services.tasks.create({
    projectId: project.id,
    title: "Do it",
    description: "With a picture",
    labels: ["ui"],
    epicId: epic.id,
    plan: {
      context: "Why",
      phases: [{ title: "One", steps: [{ title: "First" }, { title: "Second" }] }],
    },
  });
  ctx.services.tasks.create({
    projectId: general.id,
    title: "A note",
    manual: true,
  });
  const image = ctx.services.attachments.upload({
    taskId: task.id,
    filename: "shot.png",
    mime: "image/png",
    bytes: PNG,
  });
  return { project, task, epic, image, folder };
}

/**
 * A bit of everything a board carries beside its tasks: a review, automations, trash, usage, relations. The
 * review is written as the old board's own reviewer left it: Cortex opens none for a task that runs on no machine.
 */
function fill(ctx: MovingContext, projectId: string, taskId: string) {
  const s = ctx.services;
  const review = randomUUID();
  ctx.db
    .prepare(
      `INSERT INTO task_reviews (id, task_id, round, cycle, status, trigger, opened_by, summary, created_at, updated_at)
       VALUES (?, ?, 1, 1, 'submitted', 'manual', 'rev', 'One issue', ?, ?)`,
    )
    .run(review, taskId, AT, AT);
  ctx.db
    .prepare(
      `INSERT INTO review_findings (id, review_id, task_id, position, severity, title, file, status, created_at)
       VALUES (?, ?, ?, 1, 'major', 'Bug', 'x.ts', 'open', ?)`,
    )
    .run(randomUUID(), review, taskId, AT);
  s.labels.setColor("ui", 120);
  s.tasks.addNote(taskId, "handover", "agent");
  s.tasks.create({ projectId, title: "Later", blockedBy: [taskId] });
  const done = s.tasks.create({ projectId, title: "Duplicate" });
  s.tasks.close(done.id, { resolution: "duplicate", byTaskId: taskId }, "agent");
  const trashed = s.tasks.create({ projectId, title: "Thrown away" });
  s.tasks.delete([trashed.id], {}, "user");
  s.customAutomations.create({
    name: "Look back",
    trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 6 } },
    action: { kind: "script", language: "python", body: "print(1)\n" },
  });
  ctx.db.exec(`INSERT INTO session_usage (harness, session_id, source_file, day, model, source, task_id, purpose, input,
      output, cache_read, cache_write_5m, cache_write_1h, requests, reported_cost_usd, updated_at) VALUES
    ('claude-code', 's-1', 's-1.jsonl', '2026-10-15', 'claude-opus-5-5', 'transcript', '${taskId}', NULL, 10, 20, 300, 4, 5, NULL, NULL, '2026-10-16T00:00:00.000Z')`);
}

/**
 * An old board server's data folder, written by a real server that is then stopped (with the folders only a board server
 * kept, see `inFolder`): two boards, history, an
 * image, a task a machine numbered, a task a machine holds, two projects of one repository, a folder whose repository
 * only its `origin` names, and a worktree with work not committed.
 */
async function writeOldFolder({
  unreadable = false,
  archivedSide = false,
}: { unreadable?: boolean; archivedSide?: boolean } = {}) {
  const home = await computer();
  const first = home.host.moving.contextOf(home.host.defaultId())!;
  const { project, task, image, folder } = seed(first);
  fill(first, project.id, task.id);
  history(first, task.id, project.id);
  threads(first, task.id);
  const numbered = first.services.tasks.create({
    projectId: project.id,
    title: "From the engine",
  });
  first.db.prepare("UPDATE tasks SET number_prefix = 'E', number = 7 WHERE id = ?").run(numbered.id);
  const engine = first.services.fleet.add({
    instanceId: "i-engine",
    name: "engine",
    routes: [{ kind: "socket" as const, deviceId: "device-1" }],
  });
  const heldTask = first.services.tasks.create({
    projectId: project.id,
    title: "On the engine",
  });
  first.db
    .prepare("INSERT INTO task_holds (task_id, machine_id, held_at) VALUES (?, ?, ?)")
    .run(heldTask.id, engine.id, AT);
  const toolFolder = mkdtempSync(join(tmpdir(), "tool-"));
  gitIn(toolFolder, "init", "-q");
  gitIn(toolFolder, "remote", "add", "origin", "https://github.com/acme/tool.git");
  const tool = first.services.projects.create({ title: "Tool" });
  inFolder(first, tool.id, toolFolder);

  const side = await home.host.create({ name: "Side", color: 200 });
  const second = home.host.moving.contextOf(side.id)!;
  // Two folders of one repository: a board server kept a project for each.
  const one = second.services.projects.create({
    title: "One",
    repository: "github.com/acme/x",
  });
  inFolder(second, one.id, mkdtempSync(join(tmpdir(), "one-")));
  const two = second.services.projects.create({ title: "Two" });
  inFolder(second, two.id, mkdtempSync(join(tmpdir(), "two-")));
  second.db.prepare("UPDATE projects SET repository = 'github.com/acme/x' WHERE id = ?").run(two.id);
  second.services.tasks.create({ projectId: one.id, title: "In one" });
  second.services.tasks.create({ projectId: one.id, title: "Also in one" });
  const inTwo = second.services.tasks.create({
    projectId: two.id,
    title: "In two",
  });
  // A board on the list whose database is gone, so it can't be read.
  const gone = unreadable ? await home.host.create({ name: "Gone", color: 200 }) : null;

  if (archivedSide) await home.host.archive(side.id);
  const dir = home.config.homeDir;
  const name = home.host.list()[0]!.name;
  await home.stop();
  if (gone) rmSync(join(dir, "boards", gone.id), { recursive: true, force: true });
  // Sail's worktree of a task, with a file not committed.
  const tree = join(dir, "worktrees", "app", "task-1");
  mkdirSync(tree, { recursive: true });
  gitIn(tree, "init", "-q");
  writeFileSync(join(tree, "draft.txt"), "not committed\n");
  // The old runner's clone of a project, pushed, and Sail's worktree of it with a commit never pushed: clean to
  // `git status`, and only the old folder has it.
  const origin = mkdtempSync(join(tmpdir(), "origin-"));
  gitIn(origin, "init", "-q", "--bare");
  const clone = join(dir, "runner", "repos", "github.com-acme-app");
  gitIn(tmpdir(), "clone", "-q", origin, clone);
  const commit = (cwd: string, message: string) =>
    gitIn(
      cwd,
      "-c",
      "user.name=Sail",
      "-c",
      "user.email=sail@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      message,
    );
  commit(clone, "First");
  gitIn(clone, "push", "-q", "origin", "HEAD");
  const unpushed = join(dir, "runner", "worktrees", "app", "task-2");
  gitIn(clone, "worktree", "add", "-q", "-b", "task-2", unpushed);
  commit(unpushed, "Not pushed");
  return {
    dir,
    name,
    project,
    task,
    image,
    folder,
    numbered,
    heldTask,
    tool,
    one,
    two,
    inTwo,
  };
}

/** Where the folders of `writeOldFolder` are kept, one for each way it was asked for. */
let written: string;
const writing = new Map<string, ReturnType<typeof writeOldFolder>>();
beforeAll(() => {
  written = mkdtempSync(join(tmpdir(), `${BRAND.id}-old-folders-`));
});
afterAll(() => removeFolder(written));
/** The copies the running test has. */
const copies: string[] = [];
/** The databases it has open in them. */
const databases: DatabaseSync[] = [];

/** An old board server's data folder (`writeOldFolder`) of the test's own. Writing one takes longer than most tests here. */
async function oldFolder(how: Parameters<typeof writeOldFolder>[0] = {}) {
  const key = JSON.stringify(how);
  if (!writing.has(key)) {
    writing.set(
      key,
      writeOldFolder(how).then((old) => {
        // Kept out of the server's own folder, which goes with it after the test.
        const kept = join(written, String(writing.size));
        cpSync(old.dir, kept, { recursive: true });
        return { ...old, dir: kept };
      }),
    );
  }
  const old = await writing.get(key)!;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${BRAND.id}-old-`)));
  copies.push(dir);
  cpSync(old.dir, dir, { recursive: true });
  // A worktree and its clone name each other by their full paths.
  gitIn(
    join(dir, "runner", "repos", "github.com-acme-app"),
    "worktree",
    "repair",
    join(dir, "runner", "worktrees", "app", "task-2"),
  );
  return { ...old, dir };
}

const OWNER = { kind: "owner", id: "browser", name: "Test browser" } as const;

async function cortexOn(oldBoardHome: string, overrides: IntegrationOverrides = {}): Promise<BoardsServer> {
  return onFreePort((port) => boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port, oldBoardHome }, overrides));
}

/** The boards Cortex has besides its own first one, by name. */
function arrived(cloud: BoardsServer): Map<string, { id: string; ctx: MovingContext }> {
  const boards = cloud.host.list().filter((b) => b.id !== cloud.host.defaultId());
  return new Map(boards.map((b) => [b.name, { id: b.id, ctx: cloud.host.moving.contextOf(b.id)! }]));
}

// Each test opens real database files, which a busy Windows runner has taken past the default 15s to write.
describe("the old folder Cortex offers", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("is never its own data dir or its runner's, which an old install's HOME names", () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-homes-`));
    // The default runner folder is under the user's home: a throwaway one, never the real one.
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    try {
      const custom = join(base, "custom");
      const { runner, cortex } = serviceConfigs({
        [brandEnv("HOME")]: custom,
        [brandEnv("CORTEX_HOME")]: join(base, "cortex"),
        [brandEnv("WEB_DIST")]: join(base, "web"),
      });
      const config = cortex();
      // The service's runner is in the folder the old board server had, which the Cortex is told to read.
      expect([runner.homeDir, config.localRunner?.homeDir, config.oldBoardHome]).toEqual([custom, custom, custom]);
      expect(oldBoardDirOf(config)).toBeNull();
      const elsewhere = { homeDir: join(base, "cortex"), localRunner: null };
      expect(oldBoardDirOf({ ...elsewhere, oldBoardHome: join(base, "old") })).toBe(join(base, "old"));
      // Nor a folder that holds either, or is inside one.
      expect(oldBoardDirOf({ ...elsewhere, oldBoardHome: base })).toBeNull();
      expect(oldBoardDirOf({ ...config, oldBoardHome: join(custom, "boards") })).toBeNull();
      // Nor another name for one of them: a link to it, a root, or another case where names have none.
      const real = join(base, "real");
      mkdirSync(real);
      const link = join(base, "link");
      symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
      expect(
        oldBoardDirOf({
          homeDir: join(base, "cortex"),
          localRunner: { ...config.localRunner!, homeDir: link },
          oldBoardHome: real,
        }),
      ).toBeNull();
      expect(oldBoardDirOf({ ...elsewhere, oldBoardHome: parse(base).root })).toBeNull();
      expect(oldBoardDirOf({ ...elsewhere, oldBoardHome: join(base, "CORTEX") }, "darwin")).toBeNull();
      // A folder inside it whose name starts with two dots is inside it all the same.
      const dotted = { ...elsewhere, homeDir: join(base, "old", "..cortex") };
      expect(oldBoardDirOf({ ...dotted, oldBoardHome: join(base, "old") })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("gives the service's runner HOME's folder only when it is a runner's, and never an old board's", () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-homes-`));
    // The default homes are under the user's: here, the test's.
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    try {
      const own = join(base, `.${BRAND.id}-runner`);
      const env = (home: string) => ({
        [brandEnv("HOME")]: home,
        [brandEnv("CORTEX_HOME")]: join(base, "cortex"),
        [brandEnv("WEB_DIST")]: join(base, "web"),
      });
      // A board with projects and no task yet is a board all the same.
      const board = join(base, "board");
      projectOnlyBoard(board);
      const before = snapshot(board);
      const { runner, cortex } = serviceConfigs(env(board));
      const config = cortex();
      expect([runner.homeDir, config.localRunner?.homeDir]).toEqual([own, own]);
      // Now Cortex offers it. A runner started on it by hand refuses, whichever setting names it.
      expect(oldBoardDirOf(config)).toBe(board);
      expect(() => loadConfig(env(board), ["--runner"])).toThrow(/holds the board server's data from before Cortex/);
      expect(() =>
        loadConfig({
          [brandEnv("HOME")]: join(base, "cortex"),
          [brandEnv("SIGN_IN")]: "local",
          [brandEnv("RUNNER_HOME")]: board,
        }),
      ).toThrow(new RegExp(brandEnv("RUNNER_HOME")));
      expect(snapshot(board)).toEqual(before);

      // The service's runner keeps its switches there. Once the old folder is removed, it stays where it was.
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: true }));
      rmSync(board, { recursive: true });
      expect(serviceConfigs(env(board)).runner.homeDir).toBe(own);
      expect(existsSync(board)).toBe(false);

      // A runner's own folder named by HOME stays its folder.
      const runnerHome = join(base, "my-runner");
      mkdirSync(runnerHome);
      writeFileSync(join(runnerHome, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: true }));
      expect(serviceConfigs(env(runnerHome)).runner.homeDir).toBe(runnerHome);
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("a runner's folder that a launcher names as the old board's", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("is never offered, brought or removed, while a released board's is offered, and every one stays as it was", async () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-released-`));
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    const own = join(base, `.${BRAND.id}-runner`);
    /** Where a service with this folder as its HOME puts its runner. */
    const runnerOf = (dir: string) => {
      rmSync(own, { recursive: true, force: true });
      const env = { [brandEnv("HOME")]: dir, [brandEnv("WEB_DIST")]: join(base, "web") };
      return serviceConfigs(env).runner.homeDir === dir ? "there" : "a folder of its own";
    };
    try {
      // The service's runner of this version, started and stopped in the folder HOME names, with its switches.
      const service = join(base, "service");
      mkdirSync(service);
      const runner = await startServer(
        serverConfig({ role: "runner", homeDir: service }),
        withoutProcesses({ log: { warn: () => {}, info: () => {} } }),
      );
      await runner.close();
      writeFileSync(join(service, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: false }));
      const env = localCortexEnv(
        { [brandEnv("HOME")]: service, [brandEnv("CORTEX_HOME")]: join(base, "cortex") },
        { home: own, port: 4318 },
      );
      expect(env[brandEnv("BOARD_HOME")]).toBe(service);

      const released = (name: string, layout: Parameters<typeof releasedRunner>[1]) => {
        const dir = join(base, name);
        releasedRunner(dir, layout);
        return dir;
      };
      // A runner's task and a board's in one folder, with the service's switches beside them: neither is taken.
      const mixed = released("mixed", { paired: true });
      addBoardTask(mixed);
      writeFileSync(join(mixed, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: true }));
      expect(() => loadConfig({ [brandEnv("HOME")]: mixed }, ["--runner"])).toThrow(/may be a board's and a runner's/);

      const cloud = await cortexOn(service);
      /** What Cortex makes of a folder a launcher names as the old board's. */
      const offered = async (dir: string) => {
        cloud.host.config.oldBoardHome = dir;
        const view = await cloud.host.bringing!.old();
        if (!view.found) throw new Error(`${dir} isn't found`);
        return { ...view.report, notice: cloud.host.bringing!.notice() };
      };
      const runners: Array<[dir: string, runs: string, refusal: RegExp]> = [
        [service, "there", /is a runner's folder/],
        [released("paired", { paired: true }), "there", /is a runner's folder/],
        [released("unpaired", { paired: false, unpaired: true }), "there", /is a runner's folder/],
        // Only the General project, which a board made first too, in a folder that isn't a runner's usual one.
        [released("never-paired", { paired: false }), "a folder of its own", /may be a runner's/],
        [mixed, "a folder of its own", /may be a runner's as well as a board's/],
      ];
      for (const [dir, runs, refusal] of runners) {
        const before = snapshot(dir);
        expect([dir, runnerOf(dir)]).toEqual([dir, runs]);
        expect(await offered(dir)).toMatchObject({ refusal: expect.stringMatching(refusal), boards: [], notice: null });
        await expect(cloud.host.bringing!.bringOld(OWNER)).rejects.toThrow(/runner's/);
        await expect(cloud.host.bringing!.removeOld({ typed: dir, warned: [] })).rejects.toThrow(
          /Bring its boards here first/,
        );
        expect(snapshot(dir)).toEqual(before);
      }

      // A board with projects and no task, and a board server that never had more than the General project, where it
      // kept its data.
      const projects = join(base, "board");
      projectOnlyBoard(projects);
      for (const dir of [projects, released(`.${BRAND.id}`, { paired: false })]) {
        const before = snapshot(dir);
        expect([dir, runnerOf(dir)]).toEqual([dir, "a folder of its own"]);
        const found = await offered(dir);
        expect(found).toMatchObject({ refusal: null, boards: [{ name: "Main" }] });
        expect(found.notice).toContain(`${dir} has boards that aren't here`);
        expect(snapshot(dir)).toEqual(before);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps the old folder while a runner's folder is in it, or its own runner's unsent work wasn't shown", async () => {
    const old = await oldFolder();
    // A runner of this version, started and stopped three folders down, and released ones: where no board server kept
    // one, and among the boards without being on their list.
    const deep = join(old.dir, "machines", "me", "work");
    mkdirSync(deep, { recursive: true });
    const runner = await startServer(
      serverConfig({ role: "runner", homeDir: deep }),
      withoutProcesses({ log: { warn: () => {}, info: () => {} } }),
    );
    await runner.close();
    const inside = [deep, join(old.dir, "other"), join(old.dir, "boards", "other")];
    for (const dir of inside.slice(1)) releasedRunner(dir, { paired: true });
    // The runner the old board hosted, of its version, with a note on a task it held for a board, never sent.
    const hosted = join(old.dir, "runner");
    releasedRunner(hosted, { paired: true });
    addUnsentChange(hosted);

    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    expect((await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(200);
    const shown = async () => {
      const view = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
      if (!view.found) throw new Error("no old folder");
      return { refusal: view.report.refusal, warnings: view.warnings };
    };
    /** The refusal's sentence, or null once the folder is gone. Read from the JSON, which escapes a Windows path. */
    const remove = async (warned: string[]) => {
      const res = await browser.request(`${OLD_BOARDS_PATH}/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ typed: old.dir, warned }),
      });
      if (res.status === 204) return null;
      expect(res.status).toBe(409);
      return ((await res.json()) as { error: { message: string } }).error.message;
    };
    // Each is named, and nothing else: not the old board's own boards beside it.
    const before = inside.map(snapshot);
    const first = await shown();
    const named = first.refusal!.slice(0, first.refusal!.indexOf(` inside ${old.dir} are`));
    expect(named.split(", ").toSorted()).toEqual(inside.toSorted());
    expect(await remove(first.warnings)).toMatch(/are runners' folders, which removing it would delete/);
    expect(inside.map(snapshot)).toEqual(before);

    for (const dir of inside) rmSync(dir, { recursive: true });
    const { refusal, warnings } = await shown();
    expect(refusal).toBeNull();
    const warning = `${hosted}, the runner the old board hosted, has a change to tasks it held that the board they are for hasn't had, and a task it holds for a board: removing the old folder deletes them. Let that board take them back first, or copy the folder.`;
    expect(warnings).toContain(warning);
    expect(await remove([])).toContain(warning);
    expect(existsSync(join(hosted, "data.sqlite"))).toBe(true);
    // Shown, it goes with the folder.
    expect(await remove(warnings)).toBeNull();
    expect(existsSync(old.dir)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "won't remove the folder while its runner's database can't be read, though its folder can",
    async () => {
      const old = await oldFolder();
      const hosted = join(old.dir, "runner");
      releasedRunner(hosted, { paired: true });
      addUnsentChange(hosted);
      const cloud = await cortexOn(old.dir);
      const browser = await ownerBrowser(cloud);
      expect((await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(200);
      const shown = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
      if (!shown.found) throw new Error("no old folder");
      expect(shown.report.refusal).toBeNull();
      // Shut after the owner saw the warning: the last look before removing finds it.
      const db = join(hosted, "data.sqlite");
      chmodSync(db, 0o000);
      try {
        const removed = await browser.request(`${OLD_BOARDS_PATH}/remove`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ typed: old.dir, warned: shown.warnings }),
        });
        expect(removed.status).toBe(409);
        expect(((await removed.json()) as { error: { message: string } }).error.message).toContain(
          `could be looked through (${db})`,
        );
        expect(existsSync(db)).toBe(true);
        const again = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
        if (!again.found) throw new Error("no old folder");
        expect(again.report.refusal).toContain(db);
      } finally {
        chmodSync(db, 0o600);
      }
    },
  );
});

describe("reading an old board server's folder", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("lists every board as it last was, what it brings, the machines to rejoin and worktrees left in place", async () => {
    const old = await oldFolder({ unreadable: true });
    const db = new DatabaseSync(join(old.dir, "data.sqlite"));
    const set = db.prepare("INSERT INTO settings (key, value_json) VALUES (?, ?)");
    set.run("backupEnabled", "true");
    set.run("backupRemote", JSON.stringify("git@github.com:acme/boards.git"));
    db.close();
    // A board on the list whose database is damaged.
    const list = new DatabaseSync(join(old.dir, "server.sqlite"), { readOnly: true });
    const gone = list.prepare("SELECT id FROM boards WHERE name = 'Gone'").get() as { id: string };
    list.close();
    mkdirSync(join(old.dir, "boards", gone.id));
    writeFileSync(join(old.dir, "boards", gone.id, "data.sqlite"), "not a database ".repeat(500));
    // The last change is only in the write-ahead log: the server stopped before folding it into the database.
    const live = new DatabaseSync(join(old.dir, "data.sqlite"));
    databases.push(live);
    live.exec("PRAGMA wal_autocheckpoint = 0");
    live.prepare("UPDATE tasks SET title = 'Renamed last' WHERE id = ?").run(old.task.id);
    expect(existsSync(join(old.dir, "data.sqlite-wal"))).toBe(true);
    const before = snapshot(old.dir);
    const read = await readOldFolder(old.dir, {
      runGit: defaultRunGit,
      cortexUrl: "http://100.64.0.9:4319",
      ownRunners: [],
    });
    expect(read.report.refusal).toBeNull();
    expect(read.report.boards.map((b) => [b.name, b.archived])).toEqual([
      [old.name, false],
      ["Side", false],
    ]);
    expect(read.report.unreadable).toEqual([expect.stringMatching(/^Gone: .*not a database/)]);
    const last = read.boards[0]!.dump.tasks.find((b) => b.task.id === old.task.id)!;
    expect(last.task.title).toBe("Renamed last");
    const main = read.report.boards[0]!;
    expect(main.counts).toMatchObject({
      machineNumbered: 1,
      sailRuns: 1,
      notifications: 1,
      images: 1,
    });
    expect(main.held).toEqual([heldByEngine]);
    // At a terminal, a sentence.
    expect(reportLines(read.report)).toContainEqual(
      expect.stringMatching(
        new RegExp(`held by engine\\. .*changes made on engine since ${heldByEngine.since} aren't brought`),
      ),
    );
    // The folder's origin names the repository its project didn't store.
    expect(main.projects.find((p) => p.title === "Tool")).toMatchObject({
      fate: "repository",
      repository: "github.com/acme/tool",
    });
    // Projects made in the same millisecond come in either order.
    const fates = read.report.boards[1]!.projects.map((p) => [p.title, p.fate, p.into?.title ?? null]);
    expect(fates.sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ["General", "as-is", null],
      ["One", "repository", null],
      ["Two", "combined", "One"],
    ]);
    expect(read.report.machines).toEqual([
      {
        name: "engine",
        command: expect.stringContaining("connect http://100.64.0.9:4319 <code>"),
      },
    ]);
    expect(read.report.worktrees).toEqual([
      {
        path: join(old.dir, "worktrees", "app", "task-1"),
        changes: 1,
        unpushed: 0,
      },
      // Its clone shares its branches, so isn't listed again, and has nothing of its own.
      {
        path: join(old.dir, "runner", "worktrees", "app", "task-2"),
        changes: 0,
        unpushed: 1,
      },
    ]);
    expect(read.report.backups).toEqual(["acme/boards"]);
    // Nothing of the old folder changed, and nothing was added to it.
    expect(snapshot(old.dir)).toEqual(before);
  });

  it("refuses while its server runs, and when a newer version wrote it", async () => {
    const old = await oldFolder();
    const options = { runGit: defaultRunGit, cortexUrl: null, ownRunners: [] };
    writeFileSync(join(old.dir, "server.json"), JSON.stringify({ pid: 424242, url: "http://127.0.0.1:4317" }));
    const running = await readOldFolder(old.dir, {
      ...options,
      alive: () => true,
    });
    expect(running.report.refusal).toMatch(/old board server is running on it \(process 424242/);
    expect(running.boards).toEqual([]);
    // A file its last run left behind, whose process is gone, doesn't count.
    expect((await readOldFolder(old.dir, { ...options, alive: () => false })).report.refusal).toBeNull();
    rmSync(join(old.dir, "server.json"));

    const db = new DatabaseSync(join(old.dir, "data.sqlite"));
    db.prepare("INSERT INTO migrations (name, applied_at) VALUES ('999_from_the_future.sql', ?)").run(AT);
    db.close();
    const newer = await readOldFolder(old.dir, options);
    expect(newer.report.refusal).toMatch(/newer version .* used the boards/);
  });

  it("a first start of this version leaves an old folder it never migrated as it was, and says what to do", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-old-`));
    try {
      const names = migrationNames();
      const olderThanCortex = names.indexOf("087_no_pairing.sql");
      openDatabase(join(dir, "data.sqlite"), { migrateTo: names[olderThanCortex]! }).close();
      const files = () =>
        Object.fromEntries(
          readdirSync(dir, { recursive: true, withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => {
              const path = join(e.parentPath, e.name);
              return [path, createHash("sha256").update(readFileSync(path)).digest("hex")];
            }),
        );
      const before = files();
      const warned: string[] = [];
      const cloud = await cortexOn(dir, { log: { warn: (line: string) => warned.push(line), info: () => {} } });
      expect(warned).toContainEqual(expect.stringContaining(`${dir} has boards that aren't here`));
      const view = await cloud.host.bringing!.old();
      expect(view.found && view.report.boards.map((b) => b.name)).toEqual(["Main"]);
      // Started, read and offered: not a byte of the old folder changed, and its schema is the one it had.
      expect(files()).toEqual(before);
      const still = new DatabaseSync(join(dir, "data.sqlite"), { readOnly: true });
      const { name } = still.prepare("SELECT max(name) AS name FROM migrations").get() as { name: string };
      still.close();
      expect(name).toBe(names[olderThanCortex]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a board of v0.16.0 on a copy, and names what the owner asked of a held task, which today's schema drops", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-old-`));
    try {
      const db = openDatabase(join(dir, "data.sqlite"), { migrateTo: RELEASED });
      const at = "2026-11-01T00:00:00.000Z";
      db.prepare(
        "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'App', 'a', ?, ?)",
      ).run(at, at);
      db.prepare(
        `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
         VALUES ('t', 12, 'p', 'Old work', 'backlog', 'a', 'user', ?, ?, ?)`,
      ).run(at, at, at);
      db.prepare(
        "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('q', 'Site', 'b', ?, ?)",
      ).run(at, at);
      db.prepare(
        `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
         VALUES ('u', 13, 'p', 'Other work', 'backlog', 'b', 'user', ?, ?, ?)`,
      ).run(at, at, at);
      const intent = db.prepare(
        `INSERT INTO held_intents (id, group_id, task_id, target_id, action, args_json, actor, requested_at)
         VALUES (?, ?, ?, ?, ?, ?, 'user', ?)`,
      );
      intent.run("i", "g", "t", "t", "delete", "{}", at);
      // A move names where to; one request of two held tasks is one line for each task it is done to.
      intent.run("j", "h", "u", "u", "move_project", JSON.stringify({ projectId: "q" }), at);
      intent.run("k", "h", "t", "u", "move_project", JSON.stringify({ projectId: "q" }), at);
      // Into an epic of that project: two moves to two epics say which.
      const task = db.prepare(
        `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at, kind)
         VALUES (?, ?, ?, ?, 'backlog', ?, 'user', ?, ?, ?, ?)`,
      );
      task.run("e1", 20, "q", "Launch", "c", at, at, at, "epic");
      task.run("e2", 21, "q", "Polish", "d", at, at, at, "epic");
      task.run("v", 14, "p", "Copy", "e", at, at, at, "task");
      task.run("w", 15, "p", "Logo", "f", at, at, at, "task");
      intent.run("l", "m", "v", "v", "move_project", JSON.stringify({ projectId: "q", epicId: "e1" }), at);
      intent.run("n", "o", "w", "w", "move_project", JSON.stringify({ projectId: "q", epicId: "e2" }), at);
      db.close();
      const before = snapshot(dir);
      const read = await readOldFolder(dir, { runGit: defaultRunGit, cortexUrl: null, ownRunners: [] });
      expect(read.report.refusal).toBeNull();
      expect(read.report.boards.map((b) => b.name)).toEqual(["Main"]);
      // The dump is at this version's schema, and the file in the old folder isn't.
      expect(read.boards[0]!.dump.manifest.schemaVersion).toBe(migrationNames().at(-1));
      expect(snapshot(dir)).toEqual(before);
      expect(read.boards[0]!.preview.held).toEqual([
        expect.stringMatching(/#12 Old work: .*delete it.*again here/),
        expect.stringMatching(/#13 Other work: .*move it to the project Site.*again here/),
        expect.stringMatching(/#14 Copy: .*move it to the project Site, into its epic #20 Launch.*again here/),
        expect.stringMatching(/#15 Logo: .*move it to the project Site, into its epic #21 Polish.*again here/),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bringing the old folder's boards into a Cortex on this computer", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("is all or nothing, wherever it fails or the server stops, with its boards closed until then", async () => {
    const old = await oldFolder();
    /** What goes wrong once the bring's first board (0) or second (1) is ready. */
    let crash: Record<number, () => void> = {};
    const cloud = await cortexOn(old.dir, { bringCrash: (n) => crash[n]?.() });
    const browser = await ownerBrowser(cloud);
    const bring = () => browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" });
    const listed = (server: BoardsServer) => server.host.list().map((b) => b.name);
    const own = listed(cloud);
    const all = [...own, `${old.name} 2`, "Side"].toSorted();

    // The server dies as the list is written, before the bring hears of it: nothing is undone then.
    const moving = cloud.host.moving;
    const list = moving.listStaged.bind(moving);
    const opened: Array<{ status: number; why: string }> = [];
    moving.listStaged = async (id, board) => {
      const made = await list(id, board);
      const res = await browser.request(`/b/${made.id}/api/projects`);
      opened.push({ status: res.status, why: await res.text() });
      throw new BringCrash("the server stopped");
    };
    expect((await bring()).status).toBe(500);
    moving.listStaged = list;
    expect(opened).toEqual([{ status: 409, why: expect.stringContaining("being brought in") }]);
    // Held, so on no list: only the store has it.
    expect(listed(cloud)).toEqual(own);
    expect(cloud.host.store.boards.all()).toHaveLength(own.length + 1);

    // A bring again, before any restart, first undoes the one cut short. Its second board fails: both go again.
    crash = {
      1: () => {
        throw new Error("the disk is full");
      },
    };
    expect((await bring()).status).toBe(500);
    expect(cloud.host.store.boards.all().map((b) => b.name)).toEqual(own);

    // A stop after the first board: the next start doesn't open it, and takes it off again.
    crash = {
      0: () => {
        throw new BringCrash("the server stopped");
      },
    };
    expect((await bring()).status).toBe(500);
    const stopped = cloud.host.store.boards.all().find((b) => !own.includes(b.name))!;
    // The journal has it by the name it was listed by, not the one its old board had.
    expect(cloud.host.store.settings.get("boardsBringing")).toMatchObject({
      boards: [{ id: stopped.id, name: `${old.name} 2` }],
    });
    const restarted = await cloud.restart({});
    const again = await ownerBrowser(restarted);
    expect([404, 409]).toContain((await again.request(`/b/${stopped.id}/api/projects`)).status);
    await vi.waitFor(() => expect(restarted.host.store.boards.all().map((b) => b.name)).toEqual(own), SERVER_WAIT);

    // Brought at last, none is there twice, and each answers.
    const brought = await restarted.host.bringing!.bringOld(OWNER);
    expect(listed(restarted).toSorted()).toEqual(all);
    for (const board of brought.boards) expect((await again.request(`${board.path}api/projects`)).status).toBe(200);
  });

  it("keeps a board it holds out of every reach but its own, and a failed bring loses nothing moved meanwhile", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    const host = cloud.host;
    const mainId = host.defaultId();
    const main = host.moving.contextOf(mainId)!;
    const project = main.services.projects.create({ title: "Kept" });
    const task = main.services.tasks.create({ projectId: project.id, title: "Mine" });
    // A task that moved to Side, which went back to before it came: it is on no board, and a held board isn't one that
    // may have it.
    const side = await host.create({ name: "Side", color: 200 });
    const sideBefore = host.moving.contextOf(side.id)!.services.backup.dump();
    const gone = main.services.projects.create({ title: "Gone" });
    const goneTask = main.services.tasks.create({ projectId: gone.id, title: "Went" });
    const mainPath = host
      .list()
      .find((b) => b.id === mainId)!
      .path.replace(/\/$/, "");
    const away = await browser.request(`${mainPath}${PROJECT_MOVES_PATH}`, {
      method: "POST",
      json: { into: null, projectId: gone.id, to: { board: side.id } },
    });
    expect(away.status).toBe(200);
    host.moving.contextOf(side.id)!.services.backup.restoreBoard(sideBefore, { attachmentsFrom: null });
    // Archived, it is still read, and Main is the only board that runs.
    await host.archive(side.id);
    const own = host.list().map((b) => b.name);
    const list = host.moving.listStaged.bind(host.moving);
    let fail: (error: Error) => void = () => {};
    const failing = new Promise<never>((_, reject) => (fail = reject));
    // The bring says when it holds the board, however long a slow runner takes to get there.
    let reached: (id: string) => void = () => {};
    const holding = new Promise<string>((resolve) => (reached = resolve));
    host.moving.listStaged = async (id, board) => {
      const listed = await list(id, board);
      reached(id);
      await failing;
      return listed;
    };
    const by = { kind: "owner", id: "browser", name: "Test browser" } as const;
    const bringing = host.bringing!.bringOld(by);
    const held = await Promise.race([
      holding,
      bringing.then(() => {
        throw new Error("the bring ended before it held the board");
      }),
    ]);

    // Not on any list, nor a board anything finds, writes to or counts as running.
    expect(host.list().map((b) => b.name)).toEqual(own);
    expect(host.all().map((b) => b.id)).not.toContain(held);
    expect(host.readable().map((b) => b.id)).not.toContain(held);
    expect(host.moving.contextOf(held)).toBeNull();
    expect([...host.machines().values()].map((m) => m.board)).not.toContain(held);
    // Nor one a machine's lowered or revoked trust is swept on: with its tasks out of the way, a sweep there throws.
    const heldDb = new DatabaseSync(boardConfig(host.config, host.store.boards.get(held)!).dbPath);
    heldDb.exec("ALTER TABLE tasks RENAME TO tasks_away");
    try {
      expect(() => host.trustLowered()).not.toThrow();
      expect(() => host.credentialRevoked("no-such-device")).not.toThrow();
    } finally {
      heldDb.exec("ALTER TABLE tasks_away RENAME TO tasks");
      heldDb.close();
    }
    // Not a board a task that moved may be on.
    expect(host.projectMoves.whereIs(mainId, goneTask.id)).toMatchObject({ now: null });
    expect(host.projectMoves.whereIs(mainId, goneTask.id)?.unreadable).toBeUndefined();
    // Nothing done to it from outside.
    await expect(host.archive(held)).rejects.toThrow(/being brought in/);
    await expect(host.delete(held, "x")).rejects.toThrow(/being brought in/);
    expect(() => host.update(held, { name: "Other" })).toThrow(/being brought in/);
    const move = await browser.request(`${mainPath}${PROJECT_MOVES_PATH}`, {
      method: "POST",
      json: { into: null, projectId: project.id, to: { board: held } },
    });
    expect(move.status).toBeGreaterThanOrEqual(400);
    expect(main.services.tasks.resolveId(task.id)).toBe(task.id);

    // Nor does the desktop app hand this Cortex to the background service then.
    const busy = async () =>
      (await (await browser.request(`${mainPath}${CORTEX_BUSY_PATH}`)).json()) as CortexBusyReply;
    expect((await busy()).busy).toMatchObject({ why: expect.stringContaining("being brought in"), passes: true });

    fail(new Error("the disk is full"));
    await expect(bringing).rejects.toThrow("the disk is full");
    expect(host.store.boards.get(held)).toBeNull();
    expect(host.bringing!.underWay()).toBe(false);
    expect(await busy()).toEqual({ busy: null, work: 0 });
    expect(main.services.tasks.resolveId(task.id)).toBe(task.id);
  });

  it("brings nothing in while the server moves away", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const own = cloud.host.list().map((b) => b.name);
    const moves = cloud.host.serverMoves!;
    moves.leaving = () => true;
    moves.sender.goingTo = () => ({ address: "https://new.example", done: false, rollingBack: false });
    const by = { kind: "owner", id: "browser", name: "Test browser" } as const;
    const set = vi.spyOn(cloud.host.store.settings, "set");
    await expect(cloud.host.bringing!.bringOld(by)).rejects.toThrow(/moving to https:\/\/new.example/);
    expect(cloud.host.list().map((b) => b.name)).toEqual(own);
    // Not even for a moment: a bring under way would stop the move.
    expect(set.mock.calls.map(([key]) => key)).not.toContain("boardsBringing");
  });

  it("builds every board with its history, once, and the old folder stays as it was until removed", async () => {
    const old = await oldFolder({ unreadable: true });
    const before = snapshot(old.dir);
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);

    const view = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    expect(view.found && view.report.boards.length).toBe(2);
    expect(view.found && view.report.unreadable).toEqual(["Gone: its database isn't there"]);
    // Only the owner at a browser: an agent on the computer, or curl, is refused.
    expect(
      (
        await ownFetch(`${cloud.server.url}${OLD_BOARDS_PATH}/bring`, {
          method: "POST",
        })
      ).status,
    ).toBe(401);

    const res = await browser.request(`${OLD_BOARDS_PATH}/bring`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const brought = (await res.json()) as BroughtBoards;
    expect(brought.boards.map((b) => b.name)).toEqual([`${old.name} 2`, "Side"]);
    expect(brought.machines.map((m) => m.name)).toEqual(["engine"]);
    expect(brought.worktrees).toHaveLength(2);

    const boards = arrived(cloud);
    const { id: mainId, ctx: main } = boards.get(`${old.name} 2`)!;
    expect(count(main, "sail_runs")).toBe(1);
    expect(count(main, "notifications")).toBe(1);
    expect(count(main, "session_usage")).toBe(1);
    expect(main.services.tasks.detail(old.task.id).gate?.approval?.how).toBe("spoken");
    const file = join(cloud.host.moving.attachmentsDirOf(mainId), old.task.id, `${old.image.id}.png`);
    expect(readFileSync(file).equals(PNG)).toBe(true);
    // A thread's title came as its label, as what the poll read of it doesn't; one somebody named keeps that.
    const linked = main.services.tasks.detail(old.task.id).links.filter((l) => l.kind === "t3_thread");
    expect(linked.map((l) => [l.label, l.snapshot])).toEqual([
      ["Ship the thing", null],
      ["Review of #1", null],
    ]);
    // The held task came as the board knew it, and is held by nothing here.
    expect(main.services.tasks.detail(old.heldTask.id).title).toBe("On the engine");
    expect(count(main, "task_holds")).toBe(0);
    // #E7 has one of the board's numbers, and the old one still finds it.
    expect(main.services.tasks.detail(old.numbered.id).numberPrefix).toBe("");
    expect(main.services.tasks.resolveId("#E7")).toBe(old.numbered.id);
    // The project whose folder named its repository is found by it.
    expect(main.services.projects.list().find((p) => p.id === old.tool.id)?.repository).toBe("github.com/acme/tool");
    // Sail was off on both sides, so it isn't paused (see the settings of boards brought in).
    expect(main.services.sail.status().paused).toBe(false);

    const side = boards.get("Side")!.ctx;
    expect(
      side.services.projects
        .list()
        .filter((p) => p.repository === "github.com/acme/x")
        .map((p) => p.id),
    ).toEqual([old.one.id]);
    expect(side.services.tasks.summary(old.inTwo.id).projectId).toBe(old.one.id);

    // The old folder wasn't touched.
    expect(snapshot(old.dir)).toEqual(before);

    // Brought already: asked again while its boards are here, it refuses.
    const again = await browser.request(`${OLD_BOARDS_PATH}/bring`, {
      method: "POST",
    });
    expect(again.status).toBe(409);
    expect(await again.text()).toMatch(/were brought here on/);

    // Removing the old folder wants its path typed, and the owner shown what only it still has: the board that
    // couldn't be read, and changes made on the old board after the bring.
    const remove = (body: object) =>
      browser.request(`${OLD_BOARDS_PATH}/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await remove({ typed: "yes" })).status).toBe(400);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(old.dir, "data.sqlite"), later, later);
    const shown = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    if (!shown.found) throw new Error("no old folder");
    expect(shown.brought?.boards).toHaveLength(2);
    // What it said of the folders it couldn't set yet still shows, as the bring answered it.
    expect(brought.boards.flatMap((b) => b.folders).length).toBeGreaterThan(0);
    expect(shown.brought?.boards.map((b) => b.folders)).toEqual(brought.boards.map((b) => b.folders));
    expect(shown.warnings).toEqual([
      expect.stringMatching(/^Gone: its database isn't there\. It wasn't brought/),
      expect.stringMatching(/^The old board changed after its boards were brought/),
      // Sail's worktree, looked at again now: its work is in no database, so only the old folder has it.
      `${join(old.dir, "worktrees", "app", "task-1")} has a change nobody committed: removing the old folder deletes it.`,
      `${join(old.dir, "runner", "worktrees", "app", "task-2")} has a commit on branches no remote has: removing the old folder deletes it.`,
    ]);
    const unseen = await remove({
      typed: old.dir,
      warned: shown.warnings.slice(0, 1),
    });
    expect(unseen.status).toBe(409);
    expect(await unseen.text()).toMatch(/Look at this before removing it: The old board changed/);
    expect(existsSync(old.dir)).toBe(true);
    const removed = await remove({
      typed: `${old.dir}/`,
      warned: shown.warnings,
    });
    expect(removed.status).toBe(204);
    expect(existsSync(old.dir)).toBe(false);
    const after = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    expect(after.found && after.brought?.boards.length).toBe(2);
    // A machine to join again and a held task to look at: it shows until the owner is done with them.
    expect(after.found && after.removed).toBe(true);
    const shownFolders = Object.fromEntries(after.found ? after.brought!.boards.map((b) => [b.id, b.folders]) : []);
    const dismissed = await browser.request(`${OLD_BOARDS_PATH}/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shown: shownFolders }),
    });
    expect(dismissed.status).toBe(204);
    expect(await (await browser.request(OLD_BOARDS_PATH)).json()).toEqual({ found: false, dataDir: old.dir });
  });
});

describe("a first run's bring, which takes the starter board's place", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const bringReplacing = (browser: Awaited<ReturnType<typeof ownerBrowser>>) =>
    browser.request(`${OLD_BOARDS_PATH}/bring`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replaceStarter: true }),
    });
  const names = (cloud: BoardsServer) => cloud.host.list().map((b) => b.name);

  /** The starter board is as it was, and opens; the boards that came have names of their own. */
  const keptStarter = (cloud: BoardsServer, starter: string, name: string) => {
    expect(cloud.host.store.boards.get(starter)).not.toBeNull();
    expect(cloud.host.defaultId()).toBe(starter);
    expect(cloud.host.moving.contextOf(starter)).not.toBeNull();
    expect(names(cloud).toSorted()).toEqual([name, `${name} 2`, "Side"].toSorted());
  };
  /** A bring whose server stops right after its commit, with the starter board still to go, and the next start. */
  const unsettled = async (old: { dir: string }) => {
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    vi.spyOn(cloud.host.moving, "replaceStarter").mockRejectedValueOnce(new Error("the server stopped"));
    const browser = await ownerBrowser(cloud);
    expect((await bringReplacing(browser)).status).toBe(200);
    expect(cloud.host.store.settings.get("oldBoardsStarter")).toMatchObject({ id: starter });
    const settled = async (restarted: BoardsServer) => {
      await vi.waitFor(() => expect(restarted.host.store.settings.get("oldBoardsStarter")).toBeFalsy(), SERVER_WAIT);
      return restarted;
    };
    return { cloud, starter, browser, settled };
  };

  it("deletes the untouched starter board: the brought boards keep their names, and the old default one opens", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    expect(names(cloud)).toEqual([old.name]);
    const res = await bringReplacing(await ownerBrowser(cloud));
    expect(res.status).toBe(200);
    expect(((await res.json()) as BroughtBoards).boards.map((b) => b.name)).toEqual([old.name, "Side"]);
    await vi.waitFor(() => expect(names(cloud)).toEqual([old.name, "Side"]));
    expect(cloud.host.store.boards.get(starter)).toBeNull();
    const opens = cloud.host.list().find((b) => b.id === cloud.host.defaultId())!;
    expect(opens.name).toBe(old.name);
    expect(cloud.host.moving.contextOf(opens.id)!.services.tasks.detail(old.task.id).title).toBeTruthy();
    // Its files went with it, and a restart makes no new one.
    expect(existsSync(join(cloud.config.homeDir, "data.sqlite"))).toBe(false);
    const restarted = await cloud.restart();
    expect(names(restarted)).toEqual([old.name, "Side"]);
    expect(restarted.host.list().find((b) => b.id === restarted.host.defaultId())!.name).toBe(old.name);
  });

  it("keeps a starter board after a bring that failed, and one used while the next bring ran", async () => {
    const old = await oldFolder();
    let crash: (n: number) => void = (n) => {
      if (n === 1) throw new Error("the disk is full");
    };
    const cloud = await cortexOn(old.dir, { bringCrash: (n) => crash(n) });
    const starter = cloud.host.defaultId();
    const browser = await ownerBrowser(cloud);
    expect((await bringReplacing(browser)).status).toBe(500);
    expect(names(cloud)).toEqual([old.name]);
    expect(cloud.host.defaultId()).toBe(starter);
    expect(cloud.host.moving.untouchedStarter()).toBe(starter);

    const { services } = cloud.host.moving.contextOf(starter)!;
    crash = (n) => {
      if (n === 0) services.tasks.create({ projectId: services.projects.findGeneral()!.id, title: "Meanwhile" });
    };
    const res = await bringReplacing(browser);
    expect(res.status).toBe(200);
    keptStarter(cloud, starter, old.name);
    expect(services.tasks.summaries().map((t) => t.title)).toEqual(["Meanwhile"]);
    // The result names the free names the boards got, now and later.
    const wanted = [`${old.name} 2`, "Side"];
    expect(((await res.json()) as BroughtBoards).boards.map((b) => b.name)).toEqual(wanted);
    const view = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    expect(view.found && view.brought?.boards.map((b) => b.name)).toEqual(wanted);
  });

  it("doesn't take a starter board for untouched beside another, nor restored to before it was used", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    expect(cloud.host.moving.untouchedStarter()).toBe(starter);
    // The board that opens stays one the owner had.
    const personal = await cloud.host.create({ name: "Personal", color: 120 });
    expect(cloud.host.moving.untouchedStarter()).toBeNull();
    await cloud.host.archive(personal.id);
    await cloud.host.delete(personal.id, "Personal");
    expect(cloud.host.moving.untouchedStarter()).toBe(starter);

    const ctx = cloud.host.moving.contextOf(starter)!;
    const empty = dumpBoard(ctx.db);
    ctx.services.tasks.create({ projectId: ctx.services.projects.findGeneral()!.id, title: "Mine" });
    expect(cloud.host.moving.untouchedStarter()).toBeNull();
    // The backup says nothing was ever done; the database it replaced, kept beside it, still has the task.
    restoreBoardLive(ctx.db, empty);
    expect(count(ctx, "tasks")).toBe(0);
    const folder = dirname(cloud.config.dbPath);
    const replaced = () => readdirSync(folder).filter((name) => name.includes(".before-restore-"));
    expect(replaced()).toHaveLength(1);
    expect(cloud.host.moving.untouchedStarter()).toBeNull();
    expect((await bringReplacing(await ownerBrowser(cloud))).status).toBe(200);
    keptStarter(cloud, starter, old.name);
    expect(replaced()).toHaveLength(1);
  });

  it("finishes at the next start when a stop came between the bring's commit and the starter board going", async () => {
    const old = await oldFolder();
    const { cloud, starter, settled } = await unsettled(old);
    const brought = cloud.host.list().find((b) => b.id !== starter && b.name === old.name)!;
    const restarted = await settled(await cloud.restart());
    expect(restarted.host.store.boards.get(starter)).toBeNull();
    expect(names(restarted).toSorted()).toEqual([old.name, "Side"].toSorted());
    expect(restarted.host.defaultId()).toBe(brought.id);
  });

  it("at that next start, keeps a starter board used since, whatever was imported meanwhile", async () => {
    const old = await oldFolder();
    const { cloud, starter, browser, settled } = await unsettled(old);
    const brought = cloud.host.list().find((b) => b.id !== starter && b.name === old.name)!;
    // A board file imported before the next start leaves the starter to it.
    const side = cloud.host.list().find((b) => b.name === "Side")!;
    const download = await browser.request(`${BOARD_FILES_PATH}/export?board=${side.id}`);
    expect(download.status).toBe(200);
    const path = join(cloud.config.homeDir, "side.boards");
    writeFileSync(path, Buffer.from(await download.arrayBuffer()));
    expect((await importFile(browser, path)).status).toBe(200);
    expect(cloud.host.store.settings.get("oldBoardsStarter")).toMatchObject({ id: starter });
    const { services } = cloud.host.moving.contextOf(starter)!;
    services.tasks.create({ projectId: services.projects.findGeneral()!.id, title: "Mine" });

    const restarted = await settled(await cloud.restart());
    expect(restarted.host.defaultId()).toBe(starter);
    expect(count(restarted.host.moving.contextOf(starter)!, "tasks")).toBe(1);
    // No name twice: the brought board gave its own up, which the bring's result says.
    const listed = names(restarted).map((n) => n.toLowerCase());
    expect(new Set(listed).size).toBe(listed.length);
    expect(restarted.host.store.boards.get(starter)!.name).toBe(old.name);
    const name = `${old.name} 2`;
    expect(restarted.host.store.boards.get(brought.id)!.name).toBe(name);
    const view = (await (await (await ownerBrowser(restarted)).request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    expect(view.found && view.brought?.boards.find((b) => b.id === brought.id)?.name).toBe(name);
  });

  for (const machine of ["has a task made on it", "refuses"] as const) {
    it(`keeps a starter board that, while the machines drop their stores of it, ${machine}`, async () => {
      const old = await oldFolder();
      const cloud = await cortexOn(old.dir);
      const starter = cloud.host.defaultId();
      const ctx = cloud.host.moving.contextOf(starter)!;
      // A machine on the list, which the starter's deletion asks to drop its store of it.
      cloud.host.store.write(() =>
        cloud.host.store.machines.put({
          id: "m-engine",
          instanceId: "0b8f1f4e-2d4c-4d6b-9a0e-1f2a3b4c5d6e",
          name: "engine",
          routes: [],
          note: null,
          replacedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          prefix: "E",
          knownAs: cloud.server.ctx.instanceId,
        }),
      );
      const drop = vi.spyOn(ctx.integrations.fleet, "dropStore").mockImplementation(async () => {
        if (machine === "refuses") throw new AppError("CONFLICT", "engine kept its store of the board");
        ctx.services.tasks.create({ projectId: ctx.services.projects.findGeneral()!.id, title: "Meanwhile" });
        return "dropped";
      });
      const res = await bringReplacing(await ownerBrowser(cloud));
      expect(res.status).toBe(200);
      expect(drop).toHaveBeenCalled();
      expect(cloud.host.store.boards.get(starter)).not.toBeNull();
      expect(cloud.host.defaultId()).toBe(starter);
      const wanted = [`${old.name} 2`, "Side"];
      expect(((await res.json()) as BroughtBoards).boards.map((b) => b.name)).toEqual(wanted);
      expect(names(cloud).toSorted()).toEqual([old.name, ...wanted].toSorted());
      // Settled: kept, with no two boards of one name, so nothing is left for the next start.
      expect(cloud.host.store.settings.get("oldBoardsStarter")).toBeFalsy();
      // The task made while it was being deleted is still there.
      expect(ctx.db.prepare("SELECT title FROM tasks").all()).toEqual(
        machine === "refuses" ? [] : [{ title: "Meanwhile" }],
      );
    });
  }

  it("at that next start, keeps the starter board when no board brought can open", async () => {
    const old = await oldFolder();
    const { cloud, starter, settled } = await unsettled(old);
    const brought = cloud.host.store.boards.all().filter((b) => b.id !== starter);
    await cloud.stop();
    for (const board of brought) rmSync(boardFolder(cloud.config, board), { recursive: true, force: true });
    const restarted = await settled(await boardsServer(cloud.config));
    expect(restarted.host.store.boards.get(starter)).not.toBeNull();
    expect(restarted.host.defaultId()).toBe(starter);
  });

  it("opens the starter board again when its deletion fails after it closed, so the board that opens answers", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    const remove = vi.spyOn(cloud.host.store.boards, "delete").mockImplementationOnce(() => {
      throw new Error("the disk is full");
    });
    const browser = await ownerBrowser(cloud);
    const res = await bringReplacing(browser);
    expect(res.status).toBe(200);
    expect(remove).toHaveBeenCalled();
    keptStarter(cloud, starter, old.name);
    expect((await browser.request(`/b/${starter}/api/board`, { headers: { accept: "application/json" } })).status).toBe(
      200,
    );
  });
});

describe("the settings of boards brought in", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  /** Gives each board of an old folder settings, automations and skills of its own, as the released app kept them. */
  function withSettings(dir: string) {
    const [side] = readdirSync(join(dir, "boards"));
    const fillIn = (path: string, days: number, customs: string[], skill: string) => {
      const db = openDatabase(path);
      const repos = createRepos(db);
      const project = (db.prepare("SELECT id FROM projects WHERE title IN ('App', 'One')").get() as { id: string }).id;
      repos.settings.set("trashRetentionDays", days);
      for (const name of customs) {
        const id = `${name}-${days}`;
        repos.sailCustom.insert({
          id,
          name,
          trigger: { kind: "status_change", to: "done" },
          filters: { labels: [], excludeLabels: [], epicTasks: false },
          action: { kind: "shell", command: "true", timeoutSeconds: 300, inputs: [] },
          armedAt: AT,
          armedProjects: {},
          createdAt: AT,
          updatedAt: AT,
        } as never);
        const on = { automation: `custom:${id}`, mode: "on" as const, lastOnMode: null, config: {} };
        repos.sailSettings.upsert({ ...on, scopeKind: "board", scopeId: null, updatedAt: AT });
        repos.sailSettings.upsert({ ...on, scopeKind: "project", scopeId: project, updatedAt: AT });
      }
      for (const name of ["shared-name", skill]) {
        const row = { name, body: `of ${days}`, files: {}, source: "user" as const, automationId: null, updatedAt: AT };
        repos.skills.put(row);
      }
      repos.settings.set("skillsOff", ["shared-name", skill]);
      db.close();
    };
    fillIn(join(dir, "data.sqlite"), 3, ["Nightly"], "first-skill");
    fillIn(join(dir, "boards", side!, "data.sqlite"), 9, ["nightly", "Weekly"], "side-skill");
  }
  const seen = (ctx: MovingContext) => ({
    days: ctx.services.settings.get().trashRetentionDays,
    automations: ctx.services.customAutomations.list().map((custom) => custom.id),
    skills: ctx.services.skills
      .list()
      .flatMap((skill) =>
        skill.source === "user" ? [`${skill.name} ${ctx.services.skills.get(skill.name).body}`] : [],
      )
      .toSorted(),
    switches: ctx.services.sail
      .modes()
      .filter((row) => row.automation.startsWith("custom:"))
      .map((row) => `${row.scopeKind} ${row.automation} ${row.mode}`)
      .toSorted(),
    paused: ctx.services.sail.status().paused,
  });
  const bring = async (cloud: BoardsServer) => {
    const res = await (
      await ownerBrowser(cloud)
    ).request(`${OLD_BOARDS_PATH}/bring`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replaceStarter: true }),
    });
    expect(res.status).toBe(200);
  };

  const sailOf = async (cloud: BoardsServer) =>
    (await (await (await ownerBrowser(cloud)).request(BOARD_FILES_PATH)).json()) as BoardFilesView;

  it("are every board's when it is the first one in, and a later one adds only what has a free name, off", async () => {
    const old = await oldFolder();
    withSettings(old.dir);
    const cloud = await cortexOn(old.dir);
    // Only an automation of the user's is on there, which the folder and a file of it say first.
    expect(await sailOf(cloud)).toEqual({ sail: "off" });
    const view = (await (await (await ownerBrowser(cloud)).request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    expect(view.found && view.report.boards.map((b) => b.sail)).toEqual([true, true]);
    const { header } = await exportOldFolder(old.dir, join(cloud.config.homeDir, "some.boards"), { runners: [] });
    expect(header.boards.map((b) => b.sail)).toEqual([true, true]);
    await bring(cloud);
    const board = (name: string) =>
      cloud.host.moving.contextOf(cloud.host.store.boards.all().find((b) => b.name === name)!.id)!;
    const shared = {
      days: 3,
      automations: ["Nightly-3", "Weekly-9"],
      skills: ["first-skill of 3", "shared-name of 3", "side-skill of 9"],
      paused: true,
    };
    expect(seen(board(old.name))).toEqual({
      ...shared,
      switches: ["board custom:Nightly-3 on", "project custom:Nightly-3 on"],
    });
    // Side's own switch for the automation that came is off, and one for the automation that didn't is gone.
    expect(seen(board("Side"))).toEqual({
      ...shared,
      switches: ["board custom:Nightly-3 on", "project custom:Weekly-9 off"],
    });

    // Every board still has the rows it came with, which nothing reads once the one switch there is now is off.
    const { services } = board(old.name);
    services.sail.setPaused(false);
    expect(await sailOf(cloud)).toEqual({ sail: "on" });
    for (const row of services.sail.modes().filter((r) => r.mode === "on")) {
      services.sail.setScope(row.scopeKind, row.scopeId, row.automation, { mode: "off" });
    }
    expect(await sailOf(cloud)).toEqual({ sail: "off" });
  });

  it("change nothing of a server that is in use, but for what they add", async () => {
    const old = await oldFolder();
    withSettings(old.dir);
    const cloud = await cortexOn(old.dir);
    const { services } = cloud.host.moving.contextOf(cloud.host.defaultId())!;
    services.tasks.create({ projectId: services.projects.findGeneral()!.id, title: "Mine" });
    services.settings.update({ trashRetentionDays: 30 });
    services.skills.add({ body: "---\nname: shared-name\ndescription: Mine\n---\nMine." });
    const heard: string[] = [];
    cloud.host.moving.contextOf(cloud.host.defaultId())!.bus.subscribe((event) => heard.push(event.type));
    await bring(cloud);
    expect(seen(cloud.host.moving.contextOf(cloud.host.defaultId())!)).toMatchObject({
      days: 30,
      automations: ["Nightly-3", "Weekly-9"],
      skills: ["first-skill of 3", expect.stringMatching(/^shared-name [^]*Mine\.$/), "side-skill of 9"],
      switches: [],
      paused: true,
    });
    // One that was off stays off, and says nothing of the one that has its name here.
    expect(services.skills.list().flatMap((skill) => (skill.on ? [] : [skill.name]))).toEqual([
      "first-skill",
      "side-skill",
    ]);
    // Its open pages show them.
    expect(heard).toEqual(expect.arrayContaining(["settings.changed", "sail.changed", "skills.changed"]));
  });

  /** Writes a board file with `write`, imports it on a Cortex `prepare` readied, and says what its first board has then. */
  async function imported(write: (path: string) => Promise<unknown>, prepare: (ctx: MovingContext) => void = () => {}) {
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "some.boards");
      await write(path);
      const cloud = await cortexOn(join(work, "none"));
      const starter = cloud.host.defaultId();
      prepare(cloud.host.moving.contextOf(starter)!);
      expect((await importFile(await ownerBrowser(cloud), path)).status).toBe(200);
      expect(cloud.host.defaultId()).toBe(starter);
      return seen(cloud.host.moving.contextOf(starter)!);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  it("come with a board file into a Cortex nobody has set up, and only add to one somebody has, with no task yet", async () => {
    const old = await oldFolder();
    withSettings(old.dir);
    const write = (path: string) => exportOldFolder(old.dir, path, { runners: [] });
    // An automation made and deleted again leaves nothing set.
    const undone = await imported(write, ({ services: { customAutomations, projects } }) => {
      const { id } = customAutomations.create({
        name: "Mine",
        trigger: { kind: "status_change", to: "done" },
        filters: { labels: [], excludeLabels: [] },
        action: { kind: "shell", command: "true" },
        projectIds: [projects.findGeneral()!.id],
      } as never);
      customAutomations.delete(id);
    });
    expect(undone).toMatchObject({ days: 3, switches: ["board custom:Nightly-3 on"], paused: true });
    // One thing set is enough.
    const mine = await imported(write, ({ services }) => {
      services.skills.add({ body: "---\nname: my-own\ndescription: Mine\n---\nMine." });
    });
    expect(mine).toMatchObject({
      days: 30,
      automations: ["Nightly-3", "Weekly-9"],
      skills: ["first-skill of 3", expect.stringMatching(/^my-own /), "shared-name of 3", "side-skill of 9"],
      switches: [],
      paused: true,
    });
  });

  it("pause Sail before they are let go where it is on here, and leave it on when none came in", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const { services } = cloud.host.moving.contextOf(cloud.host.defaultId())!;
    const project = services.projects.create({ title: "Mine" });
    services.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    expect(await sailOf(cloud)).toEqual({ sail: "on" });

    const moving = cloud.host.moving;
    const list = moving.listStaged.bind(moving);
    let listed = 0;
    moving.listStaged = (id, board) => {
      if (++listed === 2) throw new Error("the disk is full");
      return list(id, board);
    };
    const failed = await (await ownerBrowser(cloud)).request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" });
    expect(failed.status).toBe(500);
    expect(cloud.host.list()).toHaveLength(1);
    expect(await sailOf(cloud)).toEqual({ sail: "on" });

    const release = moving.release.bind(moving);
    const atRelease: boolean[] = [];
    moving.release = (id) => {
      atRelease.push(services.sail.status().paused);
      return release(id);
    };
    await bring(cloud);
    expect(atRelease).toEqual([true, true]);
    expect(await sailOf(cloud)).toEqual({ sail: "paused" });
  });

  it("switch nothing on where a server has its own, and pause one that takes theirs from an archived board", async () => {
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const from = await cortexOn(join(work, "none"));
      const side = await from.host.create({ name: "Side", color: 200 });
      const first = from.host.moving.contextOf(from.host.defaultId())!.services;
      const second = from.host.moving.contextOf(side.id)!.services;
      const site = first.projects.create({ title: "Site" }).id;
      const shop = second.projects.create({ title: "Shop" }).id;
      const epic = second.tasks.create({ projectId: shop, title: "Checkout", kind: "epic" }).id;
      const add = (name: string) =>
        first.customAutomations.create({
          name,
          trigger: { kind: "status_change", to: "done" },
          filters: { labels: [], excludeLabels: [] },
          action: { kind: "shell", command: "true" },
          projectIds: [site],
        } as never).id;
      // Every board of a server has the same automations, so each board in its file brings them.
      const ids = [add("Live"), add("Previewed")];
      first.sail.setScope("project", site, `custom:${ids[0]}`, { mode: "on" });
      first.sail.setScope("project", site, `custom:${ids[1]}`, { mode: "preview" });
      second.sail.setScope("project", shop, `custom:${ids[0]}`, { mode: "on" });
      second.sail.setScope("epic", epic, `custom:${ids[0]}`, { mode: "preview" }, shop);
      const everywhere = add("Everywhere");
      first.sail.setScope("board", null, `custom:${everywhere}`, { mode: "on" });
      const save = async (path: string, query: string) => {
        const file = await (await ownerBrowser(from)).request(`${BOARD_FILES_PATH}/export${query}`);
        expect(file.status).toBe(200);
        writeFileSync(path, Buffer.from(await file.arrayBuffer()));
      };
      const all = join(work, "all.boards");
      await save(all, "");

      // With settings of its own, a server doesn't take those of the boards it brings.
      const to = await cortexOn(join(work, "none"));
      const contextOf = (id: string) => to.host.moving.contextOf(id)!;
      contextOf(to.host.defaultId()).services.settings.update({ trashRetentionDays: 90 });
      expect((await importFile(await ownerBrowser(to), all)).status).toBe(200);
      const switches = to.host.list().flatMap((b) => seen(contextOf(b.id)).switches);
      expect(switches).toContain(`epic custom:${ids[0]} off`);
      expect(switches.filter((line) => !line.endsWith(" off"))).toEqual([]);
      for (const board of to.host.list()) {
        for (const id of [...ids, everywhere]) {
          // For the user to switch on where they want it.
          expect(contextOf(board.id).services.automationRequests.get(id)).toMatchObject({
            everywhere: false,
            projects: [],
            refusal: "It is off: switch it on in Settings → Automations, where its projects are picked",
          });
        }
      }

      // An archived board's file alone has the server's settings too, with what is on for every project.
      await from.host.archive(side.id);
      const alone = (path: string) => save(path, `?board=${side.id}`);
      const taken = await imported(alone);
      expect(taken.switches).toContain(`board custom:${everywhere} on`);
      expect(taken.paused).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

/** Uploads a file to Cortex in parts, as the page does, and imports it. */
async function importFile(browser: Awaited<ReturnType<typeof ownerBrowser>>, path: string): Promise<Response> {
  const bytes = readFileSync(path);
  const started = await browser.request(BOARD_FILES_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ bytes: bytes.length, name: "boards" }),
  });
  expect(started.status).toBe(201);
  const upload = (await started.json()) as BoardUpload;
  for (let index = 0; index < upload.parts; index += 1) {
    const part = await browser.request(`${BOARD_FILES_PATH}/${upload.id}/parts/${index}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes.subarray(index * MOVE_PART_BYTES, (index + 1) * MOVE_PART_BYTES),
    });
    expect(part.status).toBe(200);
  }
  return browser.request(`${BOARD_FILES_PATH}/${upload.id}/import`, {
    method: "POST",
  });
}

// Each test builds an old folder, writes a board file and imports it into a Cortex: real database files, which a busy
// Windows runner has taken past the default 15s to write.
describe("board files", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("an old folder's file imports on a Cortex elsewhere, once, with its folders waiting for this computer's runner", async () => {
    const old = await oldFolder({ archivedSide: true });
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "old.boards");
      const { header } = await exportOldFolder(old.dir, path, {
        runners: ["runner-of-home"],
      });
      expect(header.boards.map((b) => b.name)).toEqual([old.name, "Side"]);
      expect(header.runners).toEqual(["runner-of-home"]);

      // A Cortex with no old folder of its own.
      const cloud = await cortexOn(join(work, "none"));
      const browser = await ownerBrowser(cloud);
      const res = await importFile(browser, path);
      expect(res.status).toBe(200);
      const brought = (await res.json()) as BroughtBoards;
      expect(brought.boards.map((b) => b.name)).toEqual([`${old.name} 2`, "Side"]);
      expect(brought.boards[0]!.held).toEqual([heldByEngine]);
      // An older Cortex reads the same as sentences.
      expect(header.boards[0]!.held).toEqual([expect.stringContaining("held by engine. It comes as")]);
      // This computer's runner isn't one of Cortex's machines: its folders wait for it.
      expect(brought.boards[0]!.folders).toEqual(expect.arrayContaining([expect.stringContaining(old.folder)]));
      const main = arrived(cloud).get(`${old.name} 2`)!.ctx;
      expect(count(main, "sail_runs")).toBe(1);
      expect(main.services.tasks.resolveId("#E7")).toBe(old.numbered.id);

      // Kept until that runner is one of Cortex's machines and connected: the sweep tries them again each minute.
      const waiting = () =>
        (cloud.host.store.settings.get("broughtFolders") as Array<{
          boardId: string;
          folder: string;
          runners: string[];
        }>) ?? [];
      expect(waiting()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            folder: old.folder,
            runners: ["runner-of-home"],
          }),
        ]),
      );
      cloud.server.ctx.services.fleet.add({
        instanceId: "runner-of-home",
        name: "home",
        routes: [{ kind: "socket", deviceId: "home" }],
      });
      await cloud.host.bringing!.sweep();
      expect(waiting().map((w) => w.folder)).toContain(old.folder);

      // Connected, an archived board's still wait until it runs again: it can't take one, so the sweep tries none.
      const sideId = arrived(cloud).get("Side")!.id;
      const side = brought.boards.find((b) => b.name === "Side")!;
      const ofSide = () => waiting().filter((w) => w.boardId === sideId);
      expect(side.folders.length).toBeGreaterThan(0);
      expect(ofSide()).toHaveLength(side.folders.length);
      vi.spyOn(cloud.host.scope(cloud.host.defaultId()).machines.connections, "connected").mockReturnValue(true);
      const looked = vi.spyOn(cloud.host.moving, "contextOf");
      await cloud.host.bringing!.sweep();
      expect(looked.mock.calls.map(([id]) => id)).not.toContain(sideId);
      expect(ofSide()).toHaveLength(side.folders.length);

      // The same file again is refused while its boards are here.
      const again = await importFile(browser, path);
      expect(again.status).toBe(409);
      expect(await again.text()).toMatch(/was added here on/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("exports from one Cortex and imports into another", async () => {
    const old = await oldFolder();
    const first = await cortexOn(old.dir);
    const owner = await ownerBrowser(first);
    expect((await owner.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(200);
    const side = first.host.list().find((b) => b.name === "Side")!;
    // A task waiting for the owner's approval, as one an agent or a connector added on Cortex does; and one approved
    // there, sealed against a machine of that Cortex.
    const sideDb = first.host.moving.contextOf(side.id)!.db;
    sideDb.prepare("UPDATE tasks SET approval_json = NULL WHERE id = ?").run(old.inTwo.id);
    const approvedThere = {
      how: "spoken",
      by: null,
      at: AT,
      content: "0123456789abcdef.abcdef",
      place: `${old.one.id}\nmachine-of-the-first`,
      drifted: false,
      begun: false,
    };
    sideDb.prepare("UPDATE tasks SET approval_json = ? WHERE title = 'In one'").run(JSON.stringify(approvedThere));
    // A project whose folder is on a machine of that Cortex: this one doesn't know the machine.
    sideDb
      .prepare("UPDATE projects SET machine_folder = '/home/me/x', machine_folder_key = '/home/me/x' WHERE id = ?")
      .run(old.one.id);

    const download = await owner.request(`${BOARD_FILES_PATH}/export?board=${side.id}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toMatch(/filename="[a-z0-9-]+-side-\d{4}-\d{2}-\d{2}\.boards"/);
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "side.boards");
      writeFileSync(path, Buffer.from(await download.arrayBuffer()));
      const read = await readBoardFile(path, join(work, "read"));
      expect(read.header.from).toBe("cortex");
      expect(read.boards.map((b) => b.entry.name)).toEqual(["Side"]);

      const second = await cortexOn(join(work, "none"));
      const res = await importFile(await ownerBrowser(second), path);
      expect(res.status).toBe(200);
      expect(((await res.json()) as BroughtBoards).boards[0]!.folders).toEqual([
        "One: its folder /home/me/x was on a machine of the Cortex it came from; choose it again in Projects",
      ]);
      const ctx = arrived(second).get("Side")!.ctx;
      expect(
        ctx.services.tasks
          .summaries()
          .map((t) => t.title)
          .sort(),
      ).toEqual(["Also in one", "In one", "In two"]);
      // Approvals come as they were: the task that waited still waits, and the approved ones stay approved.
      const waiting = ctx.services.tasks.detail(old.inTwo.id);
      expect(waiting.gate?.approval ?? null).toBeNull();
      expect(isUnapproved(waiting)).toBe(true);
      const approved = ctx.services.tasks.summaries().find((t) => t.title === "In one")!;
      const detail = ctx.services.tasks.detail(approved.id);
      expect(detail.gate?.approval?.how).toBe("spoken");
      expect(isUnapproved(detail)).toBe(false);
      // Sealed again here, against this server's machines: the other one's isn't what it was approved for.
      const stored = JSON.parse(
        (ctx.db.prepare("SELECT approval_json FROM tasks WHERE id = ?").get(approved.id) as { approval_json: string })
          .approval_json,
      ) as { content: string | null; place: string | null };
      expect(stored.content).not.toBeNull();
      expect(stored.content).not.toBe(approvedThere.content);
      expect(stored.place).toBe(`${old.one.id}\n`);
      const moved = ctx.services.tasks.summaries().find((t) => t.title === "Also in one")!;
      expect(ctx.services.tasks.detail(moved.id).gate?.approval?.how).toBe("moved");

      // Every board at once.
      const all = await owner.request(`${BOARD_FILES_PATH}/export`);
      expect(all.headers.get(BOARD_FILE_LEFT_OUT_HEADER)).toBeNull();
      writeFileSync(path, Buffer.from(await all.arrayBuffer()));
      expect((await readBoardFile(path, join(work, "all"))).boards).toHaveLength(3);

      // One that can't be read is left out, and the answer says which.
      const moving = first.host.moving;
      const contextOf = moving.contextOf.bind(moving);
      moving.contextOf = (id) => (id === side.id ? null : contextOf(id));
      try {
        const partial = await owner.request(`${BOARD_FILES_PATH}/export`);
        expect(partial.status).toBe(200);
        expect(JSON.parse(decodeURIComponent(partial.headers.get(BOARD_FILE_LEFT_OUT_HEADER)!))).toEqual(["Side"]);
        writeFileSync(path, Buffer.from(await partial.arrayBuffer()));
        expect((await readBoardFile(path, join(work, "partial"))).boards.map((b) => b.entry.name)).not.toContain(
          "Side",
        );
      } finally {
        moving.contextOf = contextOf;
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("refuses a file that is damaged, cut short, too long, of a newer version, or no board file", async () => {
    const old = await oldFolder();
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const good = join(work, "good.boards");
      await exportOldFolder(old.dir, good, { runners: [] });

      // More than an import takes: refused before a byte is written, with the limit named.
      const { boards } = await readOldFolder(old.dir, {
        runGit: defaultRunGit,
        cortexUrl: null,
        ownRunners: [],
      });
      const board = boards[0]!;
      const fileBoard = {
        ...board.preview,
        ...board,
        held: board.preview.held,
      };
      const meta = {
        from: "old-folder" as const,
        computer: null,
        runners: [],
        machines: [],
        worktrees: [],
        now: new Date(),
      };
      const many = join(work, "many.boards");
      await expect(
        writeBoardFile(
          many,
          Array.from({ length: 51 }, () => fileBoard),
          meta,
        ),
      ).rejects.toThrow(/That is 51 boards, and a file carries at most 50: export them a few at a time/);
      expect(existsSync(many)).toBe(false);
      expect(existsSync(`${many}.partial`)).toBe(false);
      // A stream let go before a byte of it is read leaves none of the dumps it spooled.
      const spools = join(work, "spools");
      mkdirSync(spools);
      const { stream } = boardFileStream([fileBoard], meta, { tempDir: spools });
      expect(readdirSync(spools)).toHaveLength(1);
      stream.destroy();
      await vi.waitFor(() => expect(readdirSync(spools)).toEqual([]), SERVER_WAIT);
      // Nor does one whose place can't be made.
      const notAFolder = join(work, "not-a-folder");
      writeFileSync(notAFolder, "");
      await expect(
        writeBoardFile(join(notAFolder, "x.boards"), [fileBoard], meta, { tempDir: spools }),
      ).rejects.toThrow(/EEXIST|ENOTDIR/);
      expect(readdirSync(spools)).toEqual([]);
      // What the owner must do again, past what a file takes: a cut line and the ones left out say so.
      const asked = Array.from({ length: 1001 }, (_, i) => `#${i} ${"x".repeat(i === 0 ? 600 : 10)}`);
      const { header: told, stream: unread } = boardFileStream([{ ...fileBoard, held: asked }], meta, {
        tempDir: spools,
      });
      unread.destroy();
      const { held, heldNotes } = told.boards[0]!;
      expect(heldNotes).toEqual(held);
      expect(held).toHaveLength(1000);
      expect(held[0]).toHaveLength(500);
      expect(held[0]!.endsWith("…")).toBe(true);
      expect(held.at(-1)).toMatch(/^2 more notes on held tasks/);
      const bytes = readFileSync(good);
      const copy = (name: string, content: Buffer) => {
        const path = join(work, name);
        writeFileSync(path, content);
        return path;
      };
      const read = (path: string) => readBoardFile(path, join(work, `read-${randomUUID()}`));

      const flipped = Buffer.from(bytes);
      flipped[flipped.length - 10] = flipped[flipped.length - 10]! ^ 0xff;
      await expect(read(copy("flipped.boards", flipped))).rejects.toThrow(/damaged: .* doesn't match its hash/);

      const short = copy("short.boards", bytes);
      truncateSync(short, statSync(short).size - 100);
      await expect(read(short)).rejects.toThrow(/cut short/);
      await expect(read(copy("header.boards", bytes.subarray(0, 50)))).rejects.toThrow(/cut short/);

      await expect(read(copy("long.boards", Buffer.concat([bytes, Buffer.from("x")])))).rejects.toThrow(
        /more in it than its header says/,
      );

      const line = bytes.indexOf(10);
      const header = JSON.parse(bytes.subarray(0, line).toString("utf8")) as BoardFileHeader;
      const newer = Buffer.concat([Buffer.from(JSON.stringify({ ...header, version: 2 })), bytes.subarray(line)]);
      await expect(read(copy("newer.boards", newer))).rejects.toThrow(/newer version .* wrote this file/);

      // What a yes to the import is given to is checked against what is in it.
      const entry = header.boards[0]!;
      const { tasks, projects } = entry.counts!;
      for (const wrong of [
        { counts: { tasks: tasks + 1, projects } },
        { counts: { tasks, projects: projects + 1 } },
        { sail: !entry.sail },
      ]) {
        const said = { ...header, boards: header.boards.map((b, i) => (i === 0 ? { ...b, ...wrong } : b)) };
        const lying = Buffer.concat([Buffer.from(JSON.stringify(said)), bytes.subarray(line)]);
        await expect(read(copy("lying.boards", lying))).rejects.toThrow(/isn't what its header says it is/);
      }
      // One from before it said these.
      const silent = {
        ...header,
        boards: header.boards.map((b) => ({
          ...b,
          counts: undefined,
          sail: undefined,
        })),
      };
      const older = Buffer.concat([Buffer.from(JSON.stringify(silent)), bytes.subarray(line)]);
      expect((await read(copy("older.boards", older))).boards).toHaveLength(silent.boards.length);

      await expect(read(copy("other.boards", Buffer.from("PK\u0003\u0004 a zip")))).rejects.toThrow(
        /isn't a board file/,
      );

      // Too big for an import: refused before a byte is sent.
      const cloud = await cortexOn(join(work, "none"));
      const browser = await ownerBrowser(cloud);
      const big = await browser.request(BOARD_FILES_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bytes: BOARD_FILE_MAX_BYTES + 1 }),
      });
      expect(big.status).toBe(400);
      // A damaged upload builds nothing.
      const res = await importFile(browser, join(work, "flipped.boards"));
      expect(res.status).toBe(400);
      expect(arrived(cloud).size).toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
