import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  BOARDS_SETTINGS_PLACE,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { addBoardTask, addUnsentChange, projectOnlyBoard, releasedRunner } from "../test/releasedRunner.ts";
import { exportOldFolder, reportLines } from "./cli.ts";
import { boardFileStream, readBoardFile, writeBoardFile } from "./file.ts";
import { readOldFolder } from "./folder.ts";
import { oldBoardDirOf } from "./service.ts";
import { BringCrash } from "./bring.ts";
import { boardConfig, boardFolder } from "../boards/folders.ts";
import { patchBackupState } from "../cortexBackup/state.ts";
import { AppError } from "../errors.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { DISK_TEST_TIMEOUT, PROCESS_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";
import { ownFetch } from "../test/ownFetch.ts";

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
async function oldFolder({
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

  it("gives the service's runner a folder of its own when the old install's HOME holds the old board", () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-homes-`));
    // The default homes are under the user's: here, the test's.
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    try {
      const custom = join(base, "custom");
      mkdirSync(custom);
      const db = openDatabase(join(custom, "data.sqlite"), { migrateTo: "069_sail_fleet_logbook_values" });
      const at = new Date().toISOString();
      db.prepare(
        "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'App', 'a', ?, ?)",
      ).run(at, at);
      db.prepare(
        `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
         VALUES ('t', 1, 'p', 'Old work', 'backlog', 'a', 'user', ?, ?, ?)`,
      ).run(at, at, at);
      db.close();
      const before = readFileSync(join(custom, "data.sqlite"));
      const env = {
        [brandEnv("HOME")]: custom,
        [brandEnv("CORTEX_HOME")]: join(base, "cortex"),
        [brandEnv("WEB_DIST")]: join(base, "web"),
      };
      const { runner, cortex } = serviceConfigs(env);
      const config = cortex();
      expect(runner.homeDir).toBe(join(base, `.${BRAND.id}-runner`));
      expect(config.localRunner?.homeDir).toBe(runner.homeDir);
      // Now Cortex offers it, and nothing opened it.
      expect(oldBoardDirOf(config)).toBe(custom);
      expect(readFileSync(join(custom, "data.sqlite")).equals(before)).toBe(true);
      // A runner started on it by hand refuses.
      expect(() => loadConfig(env, ["--runner"])).toThrow(/holds the board server's data from before Cortex/);
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps the service's runner where it is: in HOME only when a runner's things are there", () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-homes-`));
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    try {
      const own = join(base, `.${BRAND.id}-runner`);
      const env = (home: string) => ({
        [brandEnv("HOME")]: home,
        [brandEnv("CORTEX_HOME")]: join(base, "cortex"),
        [brandEnv("WEB_DIST")]: join(base, "web"),
      });
      // An old board with projects and no task yet is a board all the same.
      const projectsOnly = join(base, "projects-only");
      mkdirSync(projectsOnly);
      const db = openDatabase(join(projectsOnly, "data.sqlite"), { migrateTo: "069_sail_fleet_logbook_values" });
      const at = new Date().toISOString();
      db.prepare(
        "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'App', 'a', ?, ?)",
      ).run(at, at);
      db.close();
      const before = readFileSync(join(projectsOnly, "data.sqlite"));
      expect(serviceConfigs(env(projectsOnly)).runner.homeDir).toBe(own);
      expect(() => loadConfig(env(projectsOnly), ["--runner"])).toThrow(/from before Cortex/);
      expect(() =>
        loadConfig({
          [brandEnv("HOME")]: join(base, "cortex"),
          [brandEnv("SIGN_IN")]: "local",
          [brandEnv("RUNNER_HOME")]: projectsOnly,
        }),
      ).toThrow(new RegExp(brandEnv("RUNNER_HOME")));
      expect(readFileSync(join(projectsOnly, "data.sqlite")).equals(before)).toBe(true);

      // The service's runner keeps its switches there. Once the old folder is removed, it stays where it was.
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: true }));
      rmSync(projectsOnly, { recursive: true });
      expect(serviceConfigs(env(projectsOnly)).runner.homeDir).toBe(own);
      expect(existsSync(projectsOnly)).toBe(false);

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
  it("is never offered, brought or removed, whichever launcher names it with the same HOME", async () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-launch-`));
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    try {
      // The service's runner, started and stopped in the folder HOME names, with its switches.
      const dir = join(base, "service-runner");
      mkdirSync(dir);
      const runner = await startServer(
        serverConfig({ role: "runner", homeDir: dir }),
        withoutProcesses({ log: { warn: () => {}, info: () => {} } }),
      );
      await runner.close();
      writeFileSync(join(dir, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: false }));
      const before = snapshot(dir);
      // The local launcher with the same HOME: its runner goes to the default folder, and HOME is where it looks for
      // the old boards.
      const env = localCortexEnv(
        { [brandEnv("HOME")]: dir, [brandEnv("CORTEX_HOME")]: join(base, "cortex") },
        { home: join(base, `.${BRAND.id}-runner`), port: 4318 },
      );
      expect(env[brandEnv("BOARD_HOME")]).toBe(dir);
      const cloud = await cortexOn(dir);
      const view = await cloud.host.bringing!.old();
      if (!view.found) throw new Error("the folder isn't found");
      expect(view.report.refusal).toMatch(/is a runner's folder/);
      expect(view.report.boards).toEqual([]);
      const by = { kind: "owner", id: "browser", name: "Test browser" } as const;
      await expect(cloud.host.bringing!.bringOld(by)).rejects.toThrow(/runner's folder/);
      await expect(cloud.host.bringing!.removeOld({ typed: dir, warned: [] })).rejects.toThrow(
        /Bring its boards here first/,
      );
      expect(snapshot(dir)).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("is a released runner's, paired, unpaired or never, beside a board with projects and no task: each keeps what it has", async () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-released-`));
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    const by = { kind: "owner", id: "browser", name: "Test browser" } as const;
    try {
      const board = join(base, "board");
      projectOnlyBoard(board);
      const own = join(base, `.${BRAND.id}-runner`);
      for (const layout of [{ paired: true }, { paired: false, unpaired: true }, { paired: false }]) {
        // Where a released service kept it: HOME named it, or the default folder.
        const custom = join(base, `custom-${layout.paired}-${layout.unpaired ?? false}`);
        const { heldTitle } = releasedRunner(custom, layout);
        const before = snapshot(custom);
        // Only the General project, which a board made first too: neither the service's runner nor a bring takes it
        // from a folder that isn't a runner's usual one, and it is left as it is.
        const generalOnly = !layout.paired && !layout.unpaired;
        expect(
          serviceConfigs({ [brandEnv("HOME")]: custom, [brandEnv("WEB_DIST")]: join(base, "web") }).runner.homeDir,
        ).toBe(generalOnly ? own : custom);
        rmSync(own, { recursive: true, force: true });
        releasedRunner(own, layout);
        expect(() =>
          loadConfig(localCortexEnv({ [brandEnv("CORTEX_HOME")]: join(base, "cortex") }, { home: own, port: 4318 })),
        ).not.toThrow();
        // Not an old board to bring, nor remove: its task waits for the board it holds it for.
        const cloud = await cortexOn(custom);
        const view = await cloud.host.bringing!.old();
        expect(view.found && view.report.refusal).toMatch(generalOnly ? /may be a runner's/ : /is a runner's folder/);
        expect(cloud.host.bringing!.notice()).toBeNull();
        await expect(cloud.host.bringing!.bringOld(by)).rejects.toThrow(/runner's/);
        await expect(cloud.host.bringing!.removeOld({ typed: custom, warned: [] })).rejects.toThrow(
          /Bring its boards here first/,
        );
        expect(snapshot(custom)).toEqual(before);
        const db = new DatabaseSync(join(custom, "data.sqlite"), { readOnly: true });
        const titles = (db.prepare("SELECT title FROM tasks").all() as Array<{ title: string }>).map((t) => t.title);
        db.close();
        expect(titles).toEqual(heldTitle ? [heldTitle] : []);
      }
      // The board is one, and is offered.
      const offered = await (await cortexOn(board)).host.bringing!.old();
      expect(offered.found && offered.report.boards.map((b) => b.name)).toEqual(["Main"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("won't let the service take a released board: General alone in its folder, or its tasks beside switches", async () => {
    const base = mkdtempSync(join(tmpdir(), `${BRAND.id}-adopt-`));
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    const own = join(base, `.${BRAND.id}-runner`);
    const env = (home: string) => ({ [brandEnv("HOME")]: home, [brandEnv("WEB_DIST")]: join(base, "web") });
    try {
      // A board server that never had more than the General project, renamed or not, where it kept its data: a board.
      const boardHome = join(base, `.${BRAND.id}`);
      releasedRunner(boardHome, { paired: false });
      const before = snapshot(boardHome);
      expect(serviceConfigs(env(boardHome)).runner.homeDir).toBe(own);
      const cloud = await cortexOn(boardHome);
      expect(cloud.host.bringing!.notice()).toContain(`${boardHome} has boards that aren't here`);
      expect(cloud.host.bringing!.notice()).toContain(`from ${BOARDS_SETTINGS_PLACE}.`);
      const view = await cloud.host.bringing!.old();
      expect(view.found && view.report.refusal).toBeNull();
      expect(snapshot(boardHome)).toEqual(before);

      // A runner's task and a board's in one folder, with the service's switches beside them: neither is taken.
      const mixed = join(base, "mixed");
      releasedRunner(mixed, { paired: true });
      addBoardTask(mixed);
      writeFileSync(join(mixed, SERVICE_SWITCHES_FILE), JSON.stringify({ runner: true, cortex: true }));
      const kept = snapshot(mixed);
      expect(serviceConfigs(env(mixed)).runner.homeDir).toBe(own);
      expect(() => loadConfig(env(mixed), ["--runner"])).toThrow(/may be a board's and a runner's/);
      const unclear = await cortexOn(mixed);
      expect(unclear.host.bringing!.notice()).toBeNull();
      const refused = await unclear.host.bringing!.old();
      expect(refused.found && refused.report.refusal).toMatch(/may be a runner's as well as a board's/);
      expect(snapshot(mixed)).toEqual(kept);
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("brings an old board with runners' folders deep inside it, and won't remove the folder while they are there", async () => {
    const old = await oldFolder();
    // A runner of this version started and stopped three folders down, with its mark and store, and a released runner,
    // paired and holding a task, with no mark, where no board server kept one.
    const deep = join(old.dir, "machines", "me", "work");
    mkdirSync(deep, { recursive: true });
    const runner = await startServer(
      serverConfig({ role: "runner", homeDir: deep }),
      withoutProcesses({ log: { warn: () => {}, info: () => {} } }),
    );
    await runner.close();
    const released = join(old.dir, "other");
    releasedRunner(released, { paired: true });
    const kept = [snapshot(deep), snapshot(released)];
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    const bring = await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" });
    expect(bring.status).toBe(200);
    const shown = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    if (!shown.found) throw new Error("no old folder");
    expect(shown.report.refusal).toContain(deep);
    expect(shown.report.refusal).toContain(released);
    const removed = await browser.request(`${OLD_BOARDS_PATH}/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ typed: old.dir, warned: shown.warnings }),
    });
    expect(removed.status).toBe(409);
    expect(await removed.text()).toMatch(/are runners' folders, which removing it would delete/);
    expect([snapshot(deep), snapshot(released)]).toEqual(kept);
    expect(existsSync(join(old.dir, "data.sqlite"))).toBe(true);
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

  it("won't remove the folder with a released runner in boards that its list doesn't name", async () => {
    const old = await oldFolder();
    const released = join(old.dir, "boards", "other");
    releasedRunner(released, { paired: true });
    addUnsentChange(released);
    const kept = snapshot(released);
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    expect((await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(200);
    const shown = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    if (!shown.found) throw new Error("no old folder");
    // The listed boards beside it are the old board's: only the runner's is named.
    expect(shown.report.refusal).toMatch(/^\S+ inside \S+ is a runner's folder/);
    expect(shown.report.refusal?.startsWith(`${released} inside ${old.dir}`)).toBe(true);
    const removed = await browser.request(`${OLD_BOARDS_PATH}/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ typed: old.dir, warned: shown.warnings }),
    });
    expect(removed.status).toBe(409);
    expect(snapshot(released)).toEqual(kept);
  });

  it("warns of what the old board's own runner hasn't sent before removing the folder, and removes a clean one", async () => {
    const old = await oldFolder();
    // The runner the old board hosted, of its version, with a note on a task it held for a board, never sent.
    const hosted = join(old.dir, "runner");
    releasedRunner(hosted, { paired: true });
    addUnsentChange(hosted);
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    expect((await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(200);
    const shown = (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
    if (!shown.found) throw new Error("no old folder");
    expect(shown.report.refusal).toBeNull();
    const warning = `${hosted}, the runner the old board hosted, has a change to tasks it held that the board they are for hasn't had, and a task it holds for a board: removing the old folder deletes them. Let that board take them back first, or copy the folder.`;
    expect(shown.warnings).toContain(warning);
    const remove = (warned: string[]) =>
      browser.request(`${OLD_BOARDS_PATH}/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ typed: old.dir, warned }),
      });
    const unseen = await remove([]);
    expect(unseen.status).toBe(409);
    // Read from the JSON: a Windows path in it has its backslashes escaped.
    expect(((await unseen.json()) as { error: { message: string } }).error.message).toContain(warning);
    expect(existsSync(join(hosted, "data.sqlite"))).toBe(true);
    // Shown, it goes with the folder, as a clean one does with no word.
    expect((await remove(shown.warnings)).status).toBe(204);
    expect(existsSync(old.dir)).toBe(false);
  });
});

describe("reading an old board server's folder", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("lists every board with what it brings, the machines to rejoin and worktrees left in place", async () => {
    const old = await oldFolder();
    const db = new DatabaseSync(join(old.dir, "data.sqlite"));
    const set = db.prepare("INSERT INTO settings (key, value_json) VALUES (?, ?)");
    set.run("backupEnabled", "true");
    set.run("backupRemote", JSON.stringify("git@github.com:acme/boards.git"));
    db.close();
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

  it("reads what is only in a database's write-ahead log, and leaves out a board whose database can't be read", async () => {
    const old = await oldFolder();
    // The last change is only in the log: the server stopped before folding it into the database.
    const live = new DatabaseSync(join(old.dir, "data.sqlite"));
    live.exec("PRAGMA wal_autocheckpoint = 0");
    live.prepare("UPDATE tasks SET title = 'Renamed last' WHERE id = ?").run(old.task.id);
    const [sideId] = readdirSync(join(old.dir, "boards"));
    rmSync(join(old.dir, "boards", sideId!, "data.sqlite-wal"), {
      force: true,
    });
    writeFileSync(join(old.dir, "boards", sideId!, "data.sqlite"), "not a database ".repeat(500));
    try {
      expect(existsSync(join(old.dir, "data.sqlite-wal"))).toBe(true);
      const read = await readOldFolder(old.dir, {
        runGit: defaultRunGit,
        cortexUrl: null,
        ownRunners: [],
      });
      expect(read.report.refusal).toBeNull();
      expect(read.report.boards.map((b) => b.name)).toEqual([old.name]);
      expect(read.report.unreadable).toEqual([expect.stringMatching(/^Side: .*not a database/)]);
      const task = read.boards[0]!.dump.tasks.find((b) => b.task.id === old.task.id)!;
      expect(task.task.title).toBe("Renamed last");
    } finally {
      live.close();
    }
  });

  it("reads a board of a version before the list of boards, at an older schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-old-`));
    try {
      const names = migrationNames();
      const db = openDatabase(join(dir, "data.sqlite"), {
        migrateTo: names[Math.floor(names.length / 2)]!,
      });
      // A board's project: a database with nothing in it may as well be a runner's, which a bring leaves alone.
      const at = new Date().toISOString();
      db.prepare(
        "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'App', 'a', ?, ?)",
      ).run(at, at);
      db.close();
      const read = await readOldFolder(dir, {
        runGit: defaultRunGit,
        cortexUrl: null,
        ownRunners: [],
      });
      expect(read.report.refusal).toBeNull();
      expect(read.report.boards.map((b) => b.name)).toEqual(["Main"]);
      // Upgraded on the copy: the dump is at this version's schema, and the file in the old folder isn't.
      expect(read.boards[0]!.dump.manifest.schemaVersion).toBe(names.at(-1));
      const still = new DatabaseSync(join(dir, "data.sqlite"), {
        readOnly: true,
      });
      const { name } = still.prepare("SELECT max(name) AS name FROM migrations").get() as { name: string };
      still.close();
      expect(name).toBe(names[Math.floor(names.length / 2)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("names what the owner asked of a held task, which the next version's migration drops", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-old-`));
    try {
      const db = openDatabase(join(dir, "data.sqlite"), { migrateTo: "087_no_pairing.sql" });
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
      const read = await readOldFolder(dir, { runGit: defaultRunGit, cortexUrl: null, ownRunners: [] });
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
  it("is all or nothing: a board that fails takes those before it off again, and a stop is undone at the next start", async () => {
    const old = await oldFolder();
    const names = (cloud: BoardsServer) => cloud.host.list().map((b) => b.name);
    // The second board fails: the first, on the list by then, goes again.
    const failing = await cortexOn(old.dir, {
      bringCrash: (n) => {
        if (n === 1) throw new Error("the disk is full");
      },
    });
    const own = names(failing);
    const browser = await ownerBrowser(failing);
    const refused = await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" });
    expect(refused.status).toBe(500);
    expect(names(failing)).toEqual(own);

    // A stop after the first board: nothing undoes it then, but the next start does, and it can be brought again.
    const stopping = await cortexOn(old.dir, {
      bringCrash: (n) => {
        if (n === 0) throw new BringCrash("the server stopped");
      },
    });
    const again = await ownerBrowser(stopping);
    expect((await again.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(500);
    // Held, so on no list, but kept until the next start takes it off.
    expect(names(stopping)).toEqual(own);
    expect(stopping.host.store.boards.all()).toHaveLength(own.length + 1);
    const restarted = await stopping.restart({});
    await vi.waitFor(() => expect(names(restarted)).toEqual(own), { timeout: 10_000 });
    const brought = await restarted.host.bringing!.bringOld({ kind: "owner", id: "browser", name: "Test browser" });
    expect(brought.boards).toHaveLength(2);
    expect(names(restarted).toSorted()).toEqual([...own, `${old.name} 2`, "Side"].toSorted());
  });

  it("undoes a stop between putting a board on the list and anything after it, and a bring again doesn't double it", async () => {
    const old = await oldFolder();
    const names = (cloud: BoardsServer) => cloud.host.list().map((b) => b.name);
    const cloud = await cortexOn(old.dir);
    const own = names(cloud);
    const moving = cloud.host.moving;
    const list = moving.listStaged.bind(moving);
    let stops = 1;
    // The server dies as the list is written, before the bring hears of it.
    moving.listStaged = async (id, board) => {
      const listed = await list(id, board);
      if (stops-- > 0) throw new BringCrash("the server stopped");
      return listed;
    };
    const by = { kind: "owner", id: "browser", name: "Test browser" } as const;
    await expect(cloud.host.bringing!.bringOld(by)).rejects.toThrow(BringCrash);
    expect(cloud.host.store.boards.all()).toHaveLength(own.length + 1);
    // A bring again, before any restart, first undoes the one cut short.
    const brought = await cloud.host.bringing!.bringOld(by);
    expect(brought.boards.map((b) => b.name)).toEqual([`${old.name} 2`, "Side"]);
    expect(names(cloud).toSorted()).toEqual([...own, `${old.name} 2`, "Side"].toSorted());
  });

  it("keeps a board it brings closed until the whole bring is done, and a restart undoes one before it opens", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    const own = cloud.host.list().map((b) => b.name);
    const moving = cloud.host.moving;
    const list = moving.listStaged.bind(moving);
    let open: () => void = () => {};
    const waiting = new Promise<void>((resolve) => (open = resolve));
    const seen: Array<{ status: number; why: string }> = [];
    let looked: () => void = () => {};
    const lookedIn = new Promise<void>((resolve) => (looked = resolve));
    moving.listStaged = async (id, board) => {
      const listed = await list(id, board);
      try {
        const res = await browser.request(`/b/${listed.id}/api/projects`);
        seen.push({ status: res.status, why: await res.text() });
      } finally {
        looked();
      }
      await waiting;
      return listed;
    };
    const by = { kind: "owner", id: "browser", name: "Test browser" } as const;
    const bringing = cloud.host.bringing!.bringOld(by);
    await lookedIn;
    expect(seen[0]).toMatchObject({ status: 409, why: expect.stringContaining("being brought in") });
    open();
    const brought = await bringing;
    // Once the bring is done, each answers.
    for (const board of brought.boards) expect((await browser.request(`${board.path}api/projects`)).status).toBe(200);

    // A stop after the first is listed: the next start doesn't open it, and takes it off again.
    const stopping = await cortexOn(old.dir, {
      bringCrash: (n) => {
        if (n === 0) throw new BringCrash("the server stopped");
      },
    });
    await expect(stopping.host.bringing!.bringOld(by)).rejects.toThrow(BringCrash);
    // Held, it is on no list: only the store has it.
    expect(stopping.host.list().map((b) => b.name)).toEqual(own);
    const cut = stopping.host.store.boards.all().find((b) => !own.includes(b.name))!;
    // The journal has it by the name it was listed by, not the one its old board had.
    expect(stopping.host.store.settings.get("boardsBringing")).toMatchObject({
      boards: [{ id: cut.id, name: `${old.name} 2` }],
    });
    const restarted = await stopping.restart({});
    const again = await ownerBrowser(restarted);
    expect([404, 409]).toContain((await again.request(`/b/${cut.id}/api/projects`)).status);
    await vi.waitFor(() => expect(restarted.host.list().map((b) => b.name)).toEqual(own), { timeout: 10_000 });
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

describe("the report of a bring", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  type Stored = BroughtBoards & { dismissed?: boolean };
  type Waiting = { boardId: string; folder: string; runners: string[]; line?: string };

  /** Each board's folder lines, as a page that shows `report` sends them. */
  const shownBy = (report: BroughtBoards) => Object.fromEntries(report.boards.map((b) => [b.id, b.folders]));

  async function broughtIn() {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const browser = await ownerBrowser(cloud);
    expect((await browser.request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(200);
    const settings = cloud.host.store.settings;
    const stored = () => settings.get("oldBoardsBrought") as Stored;
    const waiting = () => settings.get("broughtFolders") as Waiting[];
    const write = (key: string, value: unknown) => cloud.host.store.write(() => settings.set(key, value));
    return {
      old,
      cloud,
      stored,
      waiting,
      write,
      view: async () => (await (await browser.request(OLD_BOARDS_PATH)).json()) as OldBoardsView,
      /** Dismiss as a page that shows `shown` sends it: by default, the report as it is now. */
      dismiss: (shown = shownBy(stored())) =>
        browser.request(`${OLD_BOARDS_PATH}/dismiss`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ shown }),
        }),
      /** As a bring with no task held and no machine to join again leaves it: only folders that wait. */
      onlyFolders: () =>
        write("oldBoardsBrought", {
          ...stored(),
          machines: [],
          boards: stored().boards.map((b) => ({ ...b, held: [] })),
        }),
      /** This computer's runner becomes one of Cortex's machines, connected, and the folders wait for it. */
      connectRunner: () => {
        write(
          "broughtFolders",
          waiting().map((w) => ({ ...w, runners: ["runner-of-home"] })),
        );
        cloud.server.ctx.services.fleet.add({
          instanceId: "runner-of-home",
          name: "home",
          routes: [{ kind: "socket", deviceId: "home" }],
        });
        vi.spyOn(cloud.host.scope(cloud.host.defaultId()).machines.connections, "connected").mockReturnValue(true);
      },
    };
  }
  const checkout = (ok: boolean) =>
    ({ ok, error: ok ? null : "it isn't a checkout of the repository" }) as unknown as Awaited<
      ReturnType<MovingContext["integrations"]["machineProjects"]["set"]>
    >;

  it("goes by itself once the folder is gone, with only folders left for the runner", async () => {
    const report = await broughtIn();
    report.onlyFolders();
    // Whatever is left, it shows while the folder is there, to be removed.
    expect(await report.view()).toMatchObject({ found: true, removed: false });
    expect(report.waiting().length).toBeGreaterThan(0);
    // Deleted by hand, not with Remove the old folder.
    rmSync(report.old.dir, { recursive: true, force: true });
    expect(await report.view()).toEqual({ found: false, dataDir: report.old.dir });
  });

  it("stays for a machine to join again or a held task, each on its own", async () => {
    const report = await broughtIn();
    rmSync(report.old.dir, { recursive: true, force: true });
    const all = report.stored();
    report.write("oldBoardsBrought", { ...all, machines: [] });
    expect(await report.view()).toMatchObject({ found: true, removed: true });
    report.write("oldBoardsBrought", { ...all, boards: all.boards.map((b) => ({ ...b, held: [] })) });
    expect(await report.view()).toMatchObject({ found: true, removed: true });
  });

  it("stays for a backup to connect again, until Cortex has one", async () => {
    const report = await broughtIn();
    report.onlyFolders();
    report.write("oldBoardsBrought", { ...report.stored(), backups: ["acme/boards"] });
    rmSync(report.old.dir, { recursive: true, force: true });
    expect(await report.view()).toMatchObject({ removed: true, brought: { backups: ["acme/boards"] } });
    patchBackupState(report.cloud.host.store, { repository: "acme/all-boards" });
    expect(await report.view()).toMatchObject({ found: false });
  });

  it("is dismissed only once the folder is gone, and only when something was brought", async () => {
    const report = await broughtIn();
    const early = await report.dismiss();
    expect(early.status).toBe(409);
    expect(await early.text()).toMatch(/remove it first/);
    // Counts only while the folder is gone.
    report.write("oldBoardsBrought", { ...report.stored(), dismissed: true });
    expect(await report.view()).toMatchObject({ found: true, removed: false });

    const none = await cortexOn(join(report.old.dir, "none"));
    const nothing = await (await ownerBrowser(none)).request(`${OLD_BOARDS_PATH}/dismiss`, { method: "POST" });
    expect(nothing.status).toBe(409);
    expect(await nothing.text()).toMatch(/nothing to dismiss/);
    // Only the owner at a browser.
    expect((await ownFetch(`${none.server.url}${OLD_BOARDS_PATH}/dismiss`, { method: "POST" })).status).toBe(401);
  });

  it("loses a folder's sentence once the sweep sets it, and says why one is refused", async () => {
    const report = await broughtIn();
    report.onlyFolders();
    const lines = () => report.stored().boards.flatMap((b) => b.folders);
    expect(report.waiting().map((w) => w.line)).toEqual(lines());
    report.connectRunner();
    for (const { ctx } of arrived(report.cloud).values()) {
      vi.spyOn(ctx.integrations.machineProjects, "set").mockImplementation(async (_machine, _project, folder) =>
        checkout(folder !== report.old.folder),
      );
    }
    await report.cloud.host.bringing!.sweep();
    expect(report.waiting()).toEqual([]);
    expect(lines()).toEqual([`App: ${report.old.folder} can't be its checkout: it isn't a checkout of the repository`]);
    // Refused, it is the owner's to choose again: the report stays until dismissed.
    rmSync(report.old.dir, { recursive: true, force: true });
    expect(await report.view()).toMatchObject({ found: true, removed: true });
    expect((await report.dismiss()).status).toBe(204);
    expect(await report.view()).toMatchObject({ found: false });
  });

  it("isn't dismissed over a refusal the sweep wrote after the page read it", async () => {
    const report = await broughtIn();
    rmSync(report.old.dir, { recursive: true, force: true });
    const lines = () => report.stored().boards.flatMap((b) => b.folders);
    const read = shownBy(report.stored());
    report.connectRunner();
    for (const { ctx } of arrived(report.cloud).values()) {
      vi.spyOn(ctx.integrations.machineProjects, "set").mockResolvedValue(checkout(false));
    }
    // Dismissed while the sweep is under way: it waits its turn, and finds what the sweep wrote.
    const sweep = report.cloud.host.bringing!.sweep();
    const stale = await report.dismiss(read);
    await sweep;
    expect(stale.status).toBe(409);
    // Projects come in the order of their random ids, so the refusals are in no fixed order.
    const refusal = ((await stale.json()) as { error: { message: string } }).error.message;
    expect(refusal).toMatch(/^Look at this before dismissing it: /);
    expect(lines()).toContainEqual(expect.stringMatching(/^App: .* can't be its checkout/));
    for (const line of lines()) expect(refusal).toContain(line);
    expect(await report.view()).toMatchObject({ found: true, removed: true });
    expect((await report.dismiss()).status).toBe(204);
    expect(await report.view()).toMatchObject({ found: false });
  });

  it("isn't dismissed over a refusal another board, or another project, already showed", async () => {
    const report = await broughtIn();
    rmSync(report.old.dir, { recursive: true, force: true });
    const [one, two] = report.stored().boards;
    const refused = "App: /work/app can't be its checkout: it isn't a checkout of the repository";
    const waits = "App: /work/app is set on this computer's runner once it is one of Cortex's machines and connected";
    const folders = (first: string[], second: string[]) =>
      report.write("oldBoardsBrought", {
        ...report.stored(),
        boards: [
          { ...one!, folders: first },
          { ...two!, folders: second },
        ],
      });
    // Read while only the first board's was refused; then the sweep refuses the second's, in the same words.
    folders([refused], [waits]);
    const read = shownBy(report.stored());
    folders([refused], [refused]);
    const stale = await report.dismiss(read);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { message: string } }).error.message).toBe(
      `Look at this before dismissing it: ${two!.name}: ${refused}`,
    );
    // The same within one board.
    folders([refused, refused], []);
    expect((await report.dismiss({ [one!.id]: [refused, waits] })).status).toBe(409);
    // A line gone since it was read, as its folder was set, is nothing to look at.
    folders([refused], []);
    expect((await report.dismiss(read)).status).toBe(204);
  });

  it("keeps the sentence of a folder the runner hasn't answered for", async () => {
    const report = await broughtIn();
    report.connectRunner();
    for (const { ctx } of arrived(report.cloud).values()) {
      vi.spyOn(ctx.integrations.machineProjects, "set").mockRejectedValue(new AppError("CONFLICT", "not connected"));
    }
    const before = report.stored();
    await report.cloud.host.bringing!.sweep();
    expect(report.stored()).toEqual(before);
    expect(report.waiting().map((w) => w.line)).toEqual(before.boards.flatMap((b) => b.folders));
  });

  it("of a version that kept no sentence with a waiting folder stays until it is dismissed", async () => {
    const report = await broughtIn();
    report.onlyFolders();
    const { dismissed: _, ...before } = report.stored();
    report.write("oldBoardsBrought", before);
    report.write(
      "broughtFolders",
      report.waiting().map(({ line: _line, ...w }) => w),
    );
    rmSync(report.old.dir, { recursive: true, force: true });
    expect(await report.view()).toMatchObject({ found: true, removed: true });
    expect((await report.dismiss()).status).toBe(204);
    expect(await report.view()).toMatchObject({ found: false });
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

  it("keeps a starter board that was used, and the brought ones get free names", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    const ctx = cloud.host.moving.contextOf(starter)!;
    ctx.services.tasks.create({ projectId: ctx.services.projects.findGeneral()!.id, title: "Mine" });
    expect((await bringReplacing(await ownerBrowser(cloud))).status).toBe(200);
    expect(names(cloud).toSorted()).toEqual([old.name, `${old.name} 2`, "Side"].toSorted());
    expect(cloud.host.defaultId()).toBe(starter);
  });

  it("keeps a starter board used while the bring ran, and the result names the free name the brought one got", async () => {
    const old = await oldFolder();
    let cloud: BoardsServer | null = null;
    cloud = await cortexOn(old.dir, {
      bringCrash: (n) => {
        if (n !== 0) return;
        const ctx = cloud!.host.moving.contextOf(cloud!.host.defaultId())!;
        ctx.services.tasks.create({ projectId: ctx.services.projects.findGeneral()!.id, title: "Meanwhile" });
      },
    });
    const starter = cloud.host.defaultId();
    const browser = await ownerBrowser(cloud);
    const res = await bringReplacing(browser);
    expect(res.status).toBe(200);
    const wanted = [`${old.name} 2`, "Side"];
    expect(((await res.json()) as BroughtBoards).boards.map((b) => b.name)).toEqual(wanted);
    expect(names(cloud).toSorted()).toEqual([old.name, ...wanted].toSorted());
    expect(cloud.host.defaultId()).toBe(starter);
    const view = (await (
      await browser.request(OLD_BOARDS_PATH, { headers: { accept: "application/json" } })
    ).json()) as {
      brought: BroughtBoards | null;
    };
    expect(view.brought?.boards.map((b) => b.name)).toEqual(wanted);
  });

  it("finishes at the next start when a stop came between the bring's commit and the starter board going", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    expect((await (await ownerBrowser(cloud)).request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(
      200,
    );
    // As a first run's bring leaves it when the server stops right after its commit: two boards of one name.
    const brought = cloud.host.list().find((b) => b.name === `${old.name} 2`)!;
    cloud.host.store.write(() => {
      cloud.host.store.boards.update(brought.id, { name: old.name, color: brought.color });
      cloud.host.store.settings.set("oldBoardsStarter", starter);
    });
    const restarted = await cloud.restart();
    await vi.waitFor(() => expect(restarted.host.store.settings.get("oldBoardsStarter")).toBeFalsy());
    expect(restarted.host.store.boards.get(starter)).toBeNull();
    expect(names(restarted).toSorted()).toEqual([old.name, "Side"].toSorted());
    expect(restarted.host.list().find((b) => b.id === restarted.host.defaultId())!.id).toBe(brought.id);
  });

  it("at that next start, a starter board used since keeps its name, and the bring's result names the free one", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    expect((await (await ownerBrowser(cloud)).request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(
      200,
    );
    const brought = cloud.host.list().find((b) => b.name === `${old.name} 2`)!;
    const ctx = cloud.host.moving.contextOf(starter)!;
    ctx.services.tasks.create({ projectId: ctx.services.projects.findGeneral()!.id, title: "Mine" });
    cloud.host.store.write(() => {
      cloud.host.store.boards.update(brought.id, { name: old.name, color: brought.color });
      const kept = cloud.host.store.settings.get("oldBoardsBrought") as { boards: Array<{ id: string; name: string }> };
      const boards = kept.boards.map((b) => (b.id === brought.id ? { ...b, name: old.name } : b));
      cloud.host.store.settings.set("oldBoardsBrought", { ...kept, boards });
      cloud.host.store.settings.set("oldBoardsStarter", starter);
    });
    const restarted = await cloud.restart();
    await vi.waitFor(() => expect(restarted.host.store.settings.get("oldBoardsStarter")).toBeFalsy());
    expect(restarted.host.defaultId()).toBe(starter);
    expect(restarted.host.store.boards.get(brought.id)!.name).toBe(`${old.name} 2`);
    const view = (await (
      await (await ownerBrowser(restarted)).request(OLD_BOARDS_PATH, { headers: { accept: "application/json" } })
    ).json()) as { brought: BroughtBoards | null };
    expect(view.brought?.boards.find((b) => b.id === brought.id)?.name).toBe(`${old.name} 2`);
  });

  it("keeps the starter board when a board is beside it, so the board that opens is still one the owner had", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    await cloud.host.create({ name: "Personal", color: 120 });
    expect((await bringReplacing(await ownerBrowser(cloud))).status).toBe(200);
    expect(cloud.host.store.boards.get(starter)).not.toBeNull();
    expect(names(cloud).toSorted()).toEqual([old.name, "Personal", `${old.name} 2`, "Side"].toSorted());
    expect((await cloud.restart()).host.defaultId()).toBe(starter);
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

  it("at the next start, keeps the starter board when no board brought can open", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    expect((await (await ownerBrowser(cloud)).request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(
      200,
    );
    const brought = cloud.host.store.boards.all().filter((b) => b.id !== starter);
    cloud.host.store.write(() => cloud.host.store.settings.set("oldBoardsStarter", starter));
    const config = cloud.config;
    await cloud.stop();
    for (const board of brought) rmSync(boardFolder(config, board), { recursive: true, force: true });
    const restarted = await boardsServer(config);
    await vi.waitFor(() => expect(restarted.host.store.settings.get("oldBoardsStarter")).toBeFalsy());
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
    expect(cloud.host.store.boards.get(starter)).not.toBeNull();
    expect(cloud.host.defaultId()).toBe(starter);
    expect(cloud.host.moving.contextOf(starter)).not.toBeNull();
    expect((await browser.request(`/b/${starter}/api/board`, { headers: { accept: "application/json" } })).status).toBe(
      200,
    );
    expect(names(cloud).toSorted()).toEqual([old.name, `${old.name} 2`, "Side"].toSorted());
  });

  it("keeps an unsettled starter for the next start, whatever is imported meanwhile", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    vi.spyOn(cloud.host.moving, "replaceStarter").mockRejectedValueOnce(new Error("something unexpected"));
    const browser = await ownerBrowser(cloud);
    expect((await bringReplacing(browser)).status).toBe(200);
    expect(cloud.host.store.settings.get("oldBoardsStarter")).toMatchObject({ id: starter });
    // A board file imported before the next start leaves the key alone.
    const side = cloud.host.list().find((b) => b.name === "Side")!;
    const download = await browser.request(`${BOARD_FILES_PATH}/export?board=${side.id}`);
    expect(download.status).toBe(200);
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "side.boards");
      writeFileSync(path, Buffer.from(await download.arrayBuffer()));
      expect((await importFile(browser, path)).status).toBe(200);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    expect(cloud.host.store.settings.get("oldBoardsStarter")).toMatchObject({ id: starter });
    // The next start settles it: kept, as a board the bring didn't make is here now, and no name twice.
    const restarted = await cloud.restart();
    await vi.waitFor(() => expect(restarted.host.store.settings.get("oldBoardsStarter")).toBeFalsy());
    const listed = names(restarted).map((n) => n.toLowerCase());
    expect(new Set(listed).size).toBe(listed.length);
    expect(restarted.host.defaultId()).toBe(starter);
  });

  it("keeps a starter board restored to a backup from before it was used, with the board the restore kept", async () => {
    const old = await oldFolder();
    const cloud = await cortexOn(old.dir);
    const starter = cloud.host.defaultId();
    const ctx = cloud.host.moving.contextOf(starter)!;
    const empty = dumpBoard(ctx.db);
    ctx.services.tasks.create({ projectId: ctx.services.projects.findGeneral()!.id, title: "Mine" });
    // The backup says nothing was ever done; the database it replaced, kept beside it, still has the task.
    restoreBoardLive(ctx.db, empty);
    expect(ctx.db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
    const folder = dirname(cloud.config.dbPath);
    const copies = () => readdirSync(folder).filter((name) => name.includes(".before-restore-"));
    expect(copies()).toHaveLength(1);
    expect(cloud.host.moving.untouchedStarter()).toBeNull();
    expect((await bringReplacing(await ownerBrowser(cloud))).status).toBe(200);
    expect(cloud.host.store.boards.get(starter)).not.toBeNull();
    expect(copies()).toHaveLength(1);
    expect(names(cloud).toSorted()).toEqual([old.name, `${old.name} 2`, "Side"].toSorted());
  });

  it("keeps it for a bring that didn't ask, and for one that failed", async () => {
    const old = await oldFolder();
    const plain = await cortexOn(old.dir);
    const starter = plain.host.defaultId();
    expect((await (await ownerBrowser(plain)).request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" })).status).toBe(
      200,
    );
    expect(names(plain).toSorted()).toEqual([old.name, `${old.name} 2`, "Side"].toSorted());
    expect(plain.host.defaultId()).toBe(starter);

    const failing = await cortexOn(old.dir, {
      bringCrash: (n) => {
        if (n === 1) throw new Error("the disk is full");
      },
    });
    const kept = failing.host.defaultId();
    expect((await bringReplacing(await ownerBrowser(failing))).status).toBe(500);
    expect(names(failing)).toEqual([old.name]);
    expect(failing.host.defaultId()).toBe(kept);
    expect(failing.host.moving.untouchedStarter()).toBe(kept);
  });
});

/** Uploads a file to Cortex in parts, as the page does, and imports it. */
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

  it("are every board's when it is the first one in, and a later one adds only what has a free name, off", async () => {
    const old = await oldFolder();
    withSettings(old.dir);
    const cloud = await cortexOn(old.dir);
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
    expect(await imported(write)).toMatchObject({
      days: 3,
      switches: ["board custom:Nightly-3 on"],
      paused: true,
    });
    const mine = await imported(write, ({ services }) => {
      services.settings.update({ trashRetentionDays: 90 });
      services.skills.add({ body: "---\nname: my-own\ndescription: Mine\n---\nMine." });
    });
    expect(mine).toMatchObject({
      days: 90,
      automations: ["Nightly-3", "Weekly-9"],
      skills: ["first-skill of 3", expect.stringMatching(/^my-own /), "shared-name of 3", "side-skill of 9"],
      switches: [],
      paused: true,
    });
    // One thing set is enough.
    const skillOnly = await imported(write, ({ services }) => {
      services.skills.add({ body: "---\nname: my-own\ndescription: Mine\n---\nMine." });
    });
    expect(skillOnly).toMatchObject({ days: 30, switches: [] });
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
    expect(undone).toMatchObject({ days: 3, switches: ["board custom:Nightly-3 on"] });
  });

  it("pause Sail with an archived board alone too, whose automations may be on for every project", async () => {
    const old = await oldFolder();
    withSettings(old.dir);
    const first = await cortexOn(old.dir);
    await bring(first);
    const side = first.host.list().find((b) => b.name === "Side")!;
    await first.host.archive(side.id);
    const owner = await ownerBrowser(first);
    const write = async (path: string) => {
      const file = await owner.request(`${BOARD_FILES_PATH}/export?board=${side.id}`);
      expect(file.status).toBe(200);
      writeFileSync(path, Buffer.from(await file.arrayBuffer()));
    };
    expect(await imported(write)).toMatchObject({ switches: ["board custom:Nightly-3 on"], paused: true });
  });

  describe("pause Sail before they are let go", () => {
    const sailOf = async (cloud: BoardsServer) =>
      (await (await (await ownerBrowser(cloud)).request(BOARD_FILES_PATH)).json()) as BoardFilesView;
    const pausedOn = (cloud: BoardsServer) =>
      cloud.host.moving.contextOf(cloud.host.defaultId())!.services.sail.status().paused;
    /** Switches Sail on for the server's own project. */
    const switchOn = (cloud: BoardsServer) => {
      const { services } = cloud.host.moving.contextOf(cloud.host.defaultId())!;
      const project = services.projects.create({ title: "Mine" });
      services.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
      return services;
    };

    it("where it is on here, and leave it alone where it is off or paused", async () => {
      const old = await oldFolder();
      const off = await cortexOn(old.dir);
      expect(await sailOf(off)).toEqual({ sail: "off" });
      const view = (await (await (await ownerBrowser(off)).request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
      expect(view.found && view.report.boards.map((b) => b.sail)).toEqual([false, false]);
      await bring(off);
      expect(pausedOn(off)).toBe(false);

      const on = await cortexOn(old.dir);
      switchOn(on);
      expect(await sailOf(on)).toEqual({ sail: "on" });
      const release = on.host.moving.release.bind(on.host.moving);
      const atRelease: boolean[] = [];
      vi.spyOn(on.host.moving, "release").mockImplementation((id) => {
        atRelease.push(pausedOn(on));
        return release(id);
      });
      await bring(on);
      expect(atRelease).toEqual([true, true]);
      expect(await sailOf(on)).toEqual({ sail: "paused" });

      const paused = await cortexOn(old.dir);
      switchOn(paused).sail.setPaused(true);
      expect(await sailOf(paused)).toEqual({ sail: "paused" });
      await bring(paused);
      expect(pausedOn(paused)).toBe(true);
    });

    it("where it is on for one of them only, which the folder and a file of it say first", async () => {
      const old = await oldFolder();
      withSettings(old.dir);
      const cloud = await cortexOn(old.dir);
      expect(await sailOf(cloud)).toEqual({ sail: "off" });
      const view = (await (await (await ownerBrowser(cloud)).request(OLD_BOARDS_PATH)).json()) as OldBoardsView;
      expect(view.found && view.report.boards.map((b) => b.sail)).toEqual([true, true]);
      const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
      try {
        const { header } = await exportOldFolder(old.dir, join(work, "some.boards"), { runners: [] });
        const shown = view.found ? view.report.boards : [];
        expect(header.boards.map(({ name, sail, counts }) => ({ name, sail, counts }))).toEqual(
          shown.map(({ name, counts: { tasks, projects } }) => ({ name, sail: true, counts: { tasks, projects } })),
        );
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
      await bring(cloud);
      expect(pausedOn(cloud)).toBe(true);
    });

    it("but not for a switch for every project that came and was turned off since", async () => {
      const [old, another] = [await oldFolder(), await oldFolder()];
      const db = openDatabase(join(old.dir, "data.sqlite"));
      createRepos(db).sailSettings.upsert({
        automation: SAIL_START_PLANNED,
        scopeKind: "board",
        scopeId: null,
        mode: "on",
        lastOnMode: null,
        config: {},
        updatedAt: AT,
      });
      db.close();
      const cloud = await cortexOn(old.dir);
      await bring(cloud);
      expect(await sailOf(cloud)).toEqual({ sail: "paused" });

      const ctx = cloud.host.moving.contextOf(cloud.host.defaultId())!;
      ctx.services.sail.setPaused(false);
      expect(await sailOf(cloud)).toEqual({ sail: "on" });
      ctx.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "off" });
      // The board that came still has its own row, which nothing reads.
      const left = "SELECT mode FROM sail_settings WHERE scope_kind = 'board'";
      expect(cloud.host.list().flatMap((b) => cloud.host.moving.contextOf(b.id)!.db.prepare(left).all())).toEqual([
        { mode: "on" },
      ]);
      expect(await sailOf(cloud)).toEqual({ sail: "off" });

      const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
      try {
        const path = join(work, "some.boards");
        await exportOldFolder(another.dir, path, { runners: [] });
        expect((await importFile(await ownerBrowser(cloud), path)).status).toBe(200);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
      expect(pausedOn(cloud)).toBe(false);
    });

    it("and leave it as it was when none came in", async () => {
      const old = await oldFolder();
      const cloud = await cortexOn(old.dir);
      switchOn(cloud);
      const list = cloud.host.moving.listStaged.bind(cloud.host.moving);
      let listed = 0;
      vi.spyOn(cloud.host.moving, "listStaged").mockImplementation((id, board) => {
        if (++listed === 2) throw new Error("The disk is full");
        return list(id, board);
      });
      const res = await (await ownerBrowser(cloud)).request(`${OLD_BOARDS_PATH}/bring`, { method: "POST" });
      expect(res.status).toBe(500);
      expect(cloud.host.list()).toHaveLength(1);
      expect(await sailOf(cloud)).toEqual({ sail: "on" });
    });
  });

  it("add an automation that several of them have switched off on each, beside what this server had", async () => {
    const old = await oldFolder();
    withSettings(old.dir);
    const first = await cortexOn(old.dir);
    await bring(first);
    // Every board of a server has the same automations, so each board in its file brings them.
    const side = first.host.moving.contextOf(first.host.list().find((b) => b.name === "Side")!.id)!;
    const one = side.services.projects.list().find((p) => p.title === "One")!;
    const epic = side.services.tasks.create({ projectId: one.id, title: "Checkout", kind: "epic" });
    side.services.sail.setScope("project", one.id, "custom:Nightly-3", { mode: "on" });
    side.services.sail.setScope("epic", epic.id, "custom:Nightly-3", { mode: "preview" }, one.id);
    const file = await (await ownerBrowser(first)).request(`${BOARD_FILES_PATH}/export`);
    expect(file.status).toBe(200);
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "all.boards");
      writeFileSync(path, Buffer.from(await file.arrayBuffer()));
      const cloud = await cortexOn(join(work, "none"));
      cloud.host.moving.contextOf(cloud.host.defaultId())!.services.settings.update({ trashRetentionDays: 90 });
      const owner = await ownerBrowser(cloud);
      expect((await importFile(owner, path)).status).toBe(200);
      const switches = () =>
        cloud.host
          .list()
          .map((b) => `${b.name}: ${seen(cloud.host.moving.contextOf(b.id)!).switches.join(", ")}`)
          .toSorted();
      const brought = switches().filter((line) => line.includes("Nightly-3"));
      expect(brought).toHaveLength(2);
      expect(brought.find((line) => line.startsWith("Side"))).toContain(
        "epic custom:Nightly-3 off, project custom:Nightly-3 off",
      );
      expect(brought.join()).not.toMatch(/ (on|preview)\b/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("add one that was on there switched off, for the user to switch on where they want it", async () => {
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const make = async (name: string) => {
        const cloud = await cortexOn(join(work, name));
        return { cloud, ...cloud.host.moving.contextOf(cloud.host.defaultId())! };
      };
      const from = await make("from");
      const site = from.services.projects.create({ title: "Site", workspaceRoot: null } as never).id;
      const add = (name: string, mode: "on" | "preview") => {
        const { id } = from.services.customAutomations.create({
          name,
          trigger: { kind: "status_change", to: "done" },
          filters: { labels: [], excludeLabels: [] },
          action: { kind: "shell", command: "true" },
          projectIds: [site],
        } as never);
        from.services.sail.setScope("project", site, `custom:${id}`, { mode });
        return id;
      };
      const ids = [add("Live", "on"), add("Previewed", "preview")];
      const file = await (await ownerBrowser(from.cloud)).request(`${BOARD_FILES_PATH}/export`);
      const path = join(work, "all.boards");
      writeFileSync(path, Buffer.from(await file.arrayBuffer()));

      const to = await make("to");
      // With settings of its own, it doesn't take those of the board it brings.
      to.services.settings.update({ trashRetentionDays: 90 });
      expect((await importFile(await ownerBrowser(to.cloud), path)).status).toBe(200);
      const side = to.cloud.host.list().find((b) => b.id !== to.cloud.host.defaultId())!;
      const brought = to.cloud.host.moving.contextOf(side.id)!;
      for (const services of [brought.services, to.services]) {
        for (const id of ids) {
          expect(services.automationRequests.get(id)).toMatchObject({
            everywhere: false,
            projects: [],
            refusal: "It is off: switch it on in Settings → Automations, where its projects are picked",
          });
        }
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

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
    const old = await oldFolder();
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

      // The same file again is refused while its boards are here.
      const again = await importFile(browser, path);
      expect(again.status).toBe(409);
      expect(await again.text()).toMatch(/was added here on/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("leaves an archived board's folders waiting until it runs again, and tries none of them meanwhile", async () => {
    const old = await oldFolder({ archivedSide: true });
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "old.boards");
      await exportOldFolder(old.dir, path, { runners: ["runner-of-home"] });
      const cloud = await cortexOn(join(work, "none"));
      // This computer's runner is one of Cortex's machines and connected.
      cloud.server.ctx.services.fleet.add({
        instanceId: "runner-of-home",
        name: "home",
        routes: [{ kind: "socket", deviceId: "home" }],
      });
      vi.spyOn(cloud.host.scope(cloud.host.defaultId()).machines.connections, "connected").mockReturnValue(true);
      const res = await importFile(await ownerBrowser(cloud), path);
      expect(res.status).toBe(200);
      const side = ((await res.json()) as BroughtBoards).boards.find((b) => b.name === "Side")!;
      expect(side.folders.length).toBeGreaterThan(0);
      for (const line of side.folders) expect(line).toMatch(/once the board runs again/);
      const sideId = arrived(cloud).get("Side")!.id;
      const waiting = () =>
        ((cloud.host.store.settings.get("broughtFolders") as Array<{ boardId: string }>) ?? []).filter(
          (w) => w.boardId === sideId,
        );
      expect(waiting()).toHaveLength(side.folders.length);
      // The sweep, each minute, doesn't try them on Side, which can't take one: they stay as they are.
      const looked = vi.spyOn(cloud.host.moving, "contextOf");
      await cloud.host.bringing!.sweep();
      await cloud.host.bringing!.sweep();
      expect(looked.mock.calls.map(([id]) => id)).not.toContain(sideId);
      expect(waiting()).toHaveLength(side.folders.length);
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

  it("builds nothing of an upload that was cancelled before its last part", async () => {
    const cloud = await cortexOn(join(tmpdir(), "no-old-folder"));
    const owner = await ownerBrowser(cloud);
    const started = await owner.request(BOARD_FILES_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bytes: 100, name: "some.boards" }),
    });
    const upload = (await started.json()) as BoardUpload;
    const res = await owner.request(`${BOARD_FILES_PATH}/${upload.id}/import`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/haven't arrived/);
    expect(cloud.host.list()).toHaveLength(1);
  });

  it("keeps an upload that is being imported, or still arriving, from the sweep of old ones", async () => {
    const old = await oldFolder();
    const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-file-`));
    try {
      const path = join(work, "old.boards");
      await exportOldFolder(old.dir, path, { runners: [] });
      const bytes = readFileSync(path);
      const cloud = await cortexOn(join(work, "none"));
      const bringing = cloud.host.bringing!;
      const dayAgo = new Date(Date.now() - 25 * 60 * 60_000);
      const upload = (age: "all" | "started") => {
        const { id } = bringing.startUpload({ bytes: bytes.length, name: "old.boards" });
        const dir = join(cloud.host.config.homeDir, "board-files", id);
        const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
        writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...meta, at: dayAgo.toISOString() }));
        bringing.part(id, 0, bytes);
        if (age === "all") utimesSync(join(dir, "file"), dayAgo, dayAgo);
        return { id, dir };
      };

      // Started a day ago, but its last part has just arrived.
      const arriving = upload("started");
      await bringing.sweep();
      expect(existsSync(arriving.dir)).toBe(true);

      // Imported as the sweep runs: the sweep leaves it to the import.
      const importing = upload("all");
      const imported = bringing.importUpload(importing.id, { kind: "owner", id: "browser", name: "Test browser" });
      await bringing.sweep();
      expect((await imported).boards.map((b) => b.name)).toContain("Side");
      // Once nothing touches one for a day, it goes.
      utimesSync(join(arriving.dir, "file"), dayAgo, dayAgo);
      await bringing.sweep();
      expect(existsSync(arriving.dir)).toBe(false);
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
