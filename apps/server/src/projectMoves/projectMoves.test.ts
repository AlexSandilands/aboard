import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  customAutomationKey,
  MOVED_TASKS_PATH,
  PROJECT_MOVES_PATH,
  REPOSITORY_ELSEWHERE_PATH,
  SAIL_START_PLANNED,
  START_GRANT_MS,
  START_GRANT_SLACK_MS,
  type MovedAwayNow,
  type ProjectMovePreview,
  type ProjectMoveResult,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import type { Db } from "../db/database.ts";
import { openDatabase } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { dumpBoard } from "../services/backup/dump.ts";
import { readDumpDir, writeDumpDir } from "../services/backup/files.ts";
import { loadDump } from "../services/backup/restore.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { freePort } from "../test/moves.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { MOVED_TABLES } from "./collect.ts";
import { SimulatedCrash, type MovePoint } from "./index.ts";
import { pointerOf } from "./pointers.ts";
import { TABLE_RULES } from "./tables.ts";
import { ownFetch } from "../test/ownFetch.ts";

const TIMEOUT = { timeout: 60_000 };
const quiet = { log: { warn: () => {}, info: () => {} } };

type Ctx = AppContext & { db: Db };

afterEach(stopServers);

/**
 * A Cortex on this computer (ADR 0041), on a free port: with `local` sign-in a request from here is the owner's, so the
 * test's requests need no credential. Another test may take the port first, and then it tries another.
 */
async function cortexHere(overrides: Parameters<typeof boardsServer>[1] = {}): Promise<BoardsServer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await boardsServer({ port: await freePort(), signIn: LOCAL_SIGN_IN, localRunner: null }, overrides);
    } catch (error) {
      if (attempt >= 5 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
}
const LOCAL_SIGN_IN = {
  provider: { kind: "local" },
  ownerEmail: "",
  origin: null,
  cookieSecret: "a cookie secret that only tests use",
} as const;

const ctxOf = (s: BoardsServer, id: string): Ctx => s.host.moving.contextOf(id)!;
const pathOf = (s: BoardsServer, id: string) => (id === s.host.defaultId() ? "" : `/b/${id}`);
const now = () => new Date().toISOString();

const preview = (s: BoardsServer, from: string, body: Record<string, unknown>) =>
  s.json<ProjectMovePreview>(`${pathOf(s, from)}${PROJECT_MOVES_PATH}/preview`, {
    method: "POST",
    json: { into: null, ...body },
  });
const move = (s: BoardsServer, from: string, body: Record<string, unknown>) =>
  s.request(`${pathOf(s, from)}${PROJECT_MOVES_PATH}`, {
    method: "POST",
    json: { into: null, ...body },
  });
const moved = async (s: BoardsServer, from: string, body: Record<string, unknown>) => {
  const res = await move(s, from, body);
  if (!res.ok) throw new Error(`The move answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as ProjectMoveResult;
};

const count = (db: Db, sql: string, ...params: Array<string | number>) =>
  (db.prepare(sql).get(...params) as { n: number }).n;
const numbers = (db: Db, projectId: string) =>
  (
    db
      .prepare("SELECT number_prefix || number AS n FROM tasks WHERE project_id = ? ORDER BY number")
      .all(projectId) as Array<{ n: string }>
  ).map((r) => r.n);

/** A project with what a project has: an epic and its tasks, a plan, labels, a review, an image, a run, usage. */
function seed(ctx: Ctx, title = "App") {
  const { services, db } = ctx;
  const project = services.projects.create({ title });
  const epic = services.tasks.create({
    projectId: project.id,
    title: "Epic",
    kind: "epic",
  });
  const task = services.tasks.create({
    projectId: project.id,
    title: "Build it",
    epicId: epic.id,
    labels: ["ui"],
    plan: {
      phases: [{ title: "Do", steps: [{ title: "Step one" }, { title: "Step two" }] }],
    },
    links: [
      {
        agentSession: {
          harness: "claude-code",
          sessionId: "AAAA-1111",
          cwd: "/tmp",
        },
      },
    ],
  });
  const other = services.tasks.create({
    projectId: project.id,
    title: "Second",
    blockedBy: [task.id],
  });
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id);
  const at = now();
  db.prepare("INSERT OR REPLACE INTO label_colors (label, hue) VALUES ('ui', 120)").run();
  const review = randomUUID();
  db.prepare(
    `INSERT INTO task_reviews (id, task_id, round, cycle, status, trigger, opened_by, created_at, updated_at)
     VALUES (?, ?, 1, 1, 'submitted', 'manual', 'user', ?, ?)`,
  ).run(review, task.id, at, at);
  db.prepare(
    `INSERT INTO review_findings (id, review_id, task_id, position, severity, title, status, created_at)
     VALUES (?, ?, ?, 1, 'minor', 'A finding', 'open', ?)`,
  ).run(randomUUID(), review, task.id, at);
  db.prepare(
    `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'succeeded', 'started it', ?, ?)`,
  ).run(randomUUID(), SAIL_START_PLANNED, task.id, project.id, `start:${task.id}`, at, at);
  db.prepare(
    `INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
     VALUES ('project', ?, ?, 'on', '{}', ?)`,
  ).run(project.id, SAIL_START_PLANNED, at);
  db.prepare(
    `INSERT INTO sail_auto_pauses (automation, project_id, paused_at, reason, resume_at)
     VALUES (?, ?, ?, 'Failed 3 times in a row.', '2026-12-01T10:30:00.000Z')`,
  ).run(SAIL_START_PLANNED, project.id, at);
  for (const [session, tokens] of [
    ["aaaa-1111", 100],
    ["shared-2222", 50],
  ] as const) {
    db.prepare(
      `INSERT INTO session_usage (harness, session_id, source_file, day, model, source, input, output)
       VALUES ('claude-code', ?, ?, '2026-12-01', 'm', 'transcript', ?, 0)`,
    ).run(session, `${session}.jsonl`, tokens);
    db.prepare(
      `INSERT INTO session_usage_cursor (harness, session_id, source_file, offset, size) VALUES ('claude-code', ?, ?, 10, 10)`,
    ).run(session, `${session}.jsonl`);
  }
  ageLinks(db);
  return { project, epic, task, other };
}

/** Links made long ago: one just made reads as an agent starting, which stands in the way of a move. */
const ageLinks = (db: Db) => db.prepare("UPDATE task_links SET created_at = '2026-01-01T00:00:00.000Z'").run();

/** An image on the task, as a paste leaves it: its row, and its file in the board's folder. */
function addImage(s: BoardsServer, boardId: string, taskId: string, { file = true } = {}) {
  const id = randomUUID();
  ctxOf(s, boardId)
    .db.prepare(
      "INSERT INTO task_attachments (id, task_id, filename, mime, size, created_at) VALUES (?, ?, 'a.png', 'image/png', 3, ?)",
    )
    .run(id, taskId, now());
  const path = join(s.host.moving.attachmentsDirOf(boardId), taskId, `${id}.png`);
  if (file) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "png");
  }
  return {
    id,
    path: (board: string) => join(s.host.moving.attachmentsDirOf(board), taskId, `${id}.png`),
  };
}

/** What a board holds, for telling that a refused move changed nothing. */
const snapshot = (db: Db) => {
  const dump = dumpBoard(db);
  return JSON.stringify({
    ...dump,
    manifest: { ...dump.manifest, appVersion: "" },
  });
};

describe("the tables a move sorts", () => {
  it("knows what each table of a board does in a move", () => {
    const db = openDatabase(":memory:");
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((t) => t.name);
    db.close();
    // A new table: say in tables.ts whether a project's rows in it move with it or stay with the board.
    expect(tables.filter((t) => !(t in TABLE_RULES))).toEqual([]);
    expect(Object.keys(TABLE_RULES).filter((t) => !tables.includes(t))).toEqual([]);
    // And one that moves is written on the other board.
    const moving = Object.entries(TABLE_RULES)
      .filter(([, rule]) => rule === "moves")
      .map(([t]) => t);
    expect(moving.filter((t) => !(MOVED_TABLES as readonly string[]).includes(t))).toEqual([]);
  });
});

describe("moving a project to another board", () => {
  it(
    "takes the project whole, keeps its ids and numbers, and leaves pointers",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const { project, epic, task, other } = seed(A);
      const image = addImage(s, main, task.id);
      A.services.projects.update(project.id, { repository: "github.com/acme/app", targetBranch: "develop" });
      A.services.tasks.update(other.id, { targetBranch: "release/2.1" }, "user");
      A.services.tasks.setDelivery(epic.id, "integration", "checkout-v2", "user", { adopted: true, byUser: true });
      const stays = A.services.tasks.create({
        projectId: A.services.projects.general().id,
        title: "Shared session",
        links: [
          {
            agentSession: {
              harness: "claude-code",
              sessionId: "SHARED-2222",
              cwd: "/tmp",
            },
          },
        ],
      });
      A.services.links.add(
        task.id,
        {
          agentSession: {
            harness: "claude-code",
            sessionId: "SHARED-2222",
            cwd: "/tmp",
          },
        },
        "user",
      );
      ageLinks(A.db);
      const trashed = A.services.tasks.create({
        projectId: project.id,
        title: "Thrown away",
      });
      A.services.tasks.delete([trashed.id], {}, "user");
      const before = count(A.db, "SELECT coalesce(sum(input), 0) AS n FROM session_usage");

      const shown = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(shown.refusals).toEqual([]);
      expect(shown.counts).toMatchObject({
        tasks: 4,
        epics: 1,
        images: 1,
        deleted: 1,
      });
      expect(shown.renumbered).toEqual([]);
      expect(shown.switchedOff.switches).toBe(1);

      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(result).toMatchObject({
        projectId: project.id,
        tasks: 4,
        renumbered: 0,
        images: { copied: 1, missing: 0 },
      });
      // The trash comes along as it is.
      expect(
        ctxOf(s, personal).db.prepare("SELECT deleted_at IS NOT NULL AS gone FROM tasks WHERE id = ?").get(trashed.id),
      ).toEqual({
        gone: 1,
      });

      const B = ctxOf(s, personal);
      expect(B.services.projects.get(project.id).title).toBe("App");
      expect(numbers(B.db, project.id)).toEqual([epic, task, other, trashed].map((t) => String(t.number)));
      const there = B.services.tasks.detail(task.id);
      expect(there.parent?.id).toBe(epic.id);
      expect(there.labels).toEqual(["ui"]);
      // What each goes into: its own target, the branch its epic took over, the project's default.
      expect(there).toMatchObject({ integrationBranch: "checkout-v2", integrationBranchAdopted: true });
      expect(B.services.tasks.detail(other.id)).toMatchObject({
        targetBranch: "release/2.1",
        projectTargetBranch: "develop",
      });
      expect(there.phases[0]!.steps.map((step) => step.title)).toEqual(["Step one", "Step two"]);
      expect(count(B.db, "SELECT count(*) AS n FROM review_findings WHERE task_id = ?", task.id)).toBe(1);
      expect(count(B.db, "SELECT count(*) AS n FROM task_relations WHERE blocker_id = ?", task.id)).toBe(1);
      expect(count(B.db, "SELECT count(*) AS n FROM sail_runs WHERE task_id = ?", task.id)).toBe(1);
      expect(count(B.db, "SELECT count(*) AS n FROM label_colors WHERE label = 'ui'")).toBe(1);
      // Its own switch is off there, so nothing starts by itself.
      expect(B.db.prepare("SELECT mode, last_on_mode FROM sail_settings WHERE scope_id = ?").get(project.id)).toEqual({
        mode: "off",
        last_on_mode: "on",
      });
      // A pause that lifts itself still does there.
      expect(B.db.prepare("SELECT resume_at FROM sail_auto_pauses WHERE project_id = ?").get(project.id)).toEqual({
        resume_at: "2026-12-01T10:30:00.000Z",
      });
      // The session only it linked goes along; the one a task that stays links too stays, so both boards add up.
      const usage = (db: Db) => count(db, "SELECT coalesce(sum(input), 0) AS n FROM session_usage");
      expect([usage(A.db), usage(B.db)]).toEqual([50, 100]);
      expect(usage(A.db) + usage(B.db)).toBe(before);
      expect(count(B.db, "SELECT count(*) AS n FROM session_usage_cursor")).toBe(1);
      expect(existsSync(image.path(personal))).toBe(true);
      expect(existsSync(image.path(main))).toBe(false);
      expect(B.services.tasks.detail(task.id).phases.length).toBe(1);
      expect(
        B.db.prepare("SELECT type FROM logbook_entries WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(task.id),
      ).toEqual({ type: "project_moved" });

      // Nothing of it is left where it was but a pointer for each task.
      expect(() => A.services.projects.get(project.id)).toThrow("not found");
      expect(count(A.db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(0);
      expect(count(A.db, "SELECT count(*) AS n FROM moved_tasks")).toBe(4);
      expect(A.services.tasks.detail(stays.id).title).toBe("Shared session");
      const where = s.host.projectMoves.whereIs(main, `#${task.number}`);
      expect(where?.now).toMatchObject({
        boardId: personal,
        taskId: task.id,
        number: task.number,
      });
      expect(s.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "gives a task whose number is taken the board's next, and its old one back when it moves back",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      // Main has #1 to #3 in General's project; Personal's own #1 and #2 take two of them.
      const { project } = seed(A);
      const general = B.services.projects.general().id;
      B.services.tasks.create({ projectId: general, title: "Mine 1" });
      B.services.tasks.create({ projectId: general, title: "Mine 2" });

      const shown = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(shown.renumbered.map((r) => `${r.from}->${r.to}`)).toEqual(["#1->#4", "#2->#5"]);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(numbers(B.db, project.id).toSorted()).toEqual(["3", "4", "5"]);
      const renumbered = B.services.tasks.summaries({ projectId: project.id }).find((t) => t.number === 4)!;
      expect(renumbered.movedFrom).toMatchObject({ board: "Main", number: 1 });
      // A new task there takes a number none of them has.
      expect(B.services.tasks.create({ projectId: general, title: "Mine 3" }).number).toBe(6);
      // Main keeps the numbers for the pointers: a new task there doesn't reuse them.
      expect(
        A.services.tasks.create({
          projectId: A.services.projects.general().id,
          title: "New",
        }).number,
      ).toBe(4);

      await moved(s, personal, { projectId: project.id, to: { board: main } });
      expect(numbers(A.db, project.id)).toEqual(["1", "2", "3"]);
      expect(A.services.tasks.summaries({ projectId: project.id }).map((t) => t.movedFrom)).toEqual([null, null, null]);
      expect(count(A.db, "SELECT count(*) AS n FROM moved_tasks")).toBe(0);
      expect(count(B.db, "SELECT count(*) AS n FROM moved_tasks")).toBe(3);
    },
    TIMEOUT.timeout,
  );

  it(
    "doesn't give a moved task a number the other board had for a task it purged",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project } = seed(A);
      // Personal had #1 to #3 once; #3 is gone for good, but a note there may still name it.
      const general = B.services.projects.general().id;
      B.services.tasks.create({ projectId: general, title: "Mine 1" });
      B.services.tasks.create({ projectId: general, title: "Mine 2" });
      const gone = B.services.tasks.create({
        projectId: general,
        title: "Gone",
      });
      B.services.tasks.delete([gone.id], {}, "user");
      B.services.tasks.purge([gone.id], "user");

      const shown = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(shown.renumbered.map((r) => `${r.from}->${r.to}`)).toEqual(["#1->#4", "#2->#5", "#3->#6"]);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(numbers(B.db, project.id).toSorted()).toEqual(["4", "5", "6"]);
    },
    TIMEOUT.timeout,
  );

  it(
    "drops links to other projects, logs them on both sides, and stops Sail on what loses a blocker",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const { project, task, other } = seed(A);
      const elsewhere = A.services.projects.create({ title: "Elsewhere" });
      const waits = A.services.tasks.create({
        projectId: elsewhere.id,
        title: "Waits",
        blockedBy: [other.id],
        sail: true,
      });
      const blocker = A.services.tasks.create({
        projectId: elsewhere.id,
        title: "Blocker",
      });
      A.db.prepare("UPDATE tasks SET sail = 1 WHERE id = ?").run(other.id);
      A.db
        .prepare("INSERT INTO task_relations (blocker_id, blocked_id, created_at, actor) VALUES (?, ?, ?, 'user')")
        .run(blocker.id, other.id, now());
      A.db.prepare("UPDATE tasks SET resolved_by_task_id = ? WHERE id = ?").run(task.id, blocker.id);

      const shown = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(shown.lostLinks.map((l) => l.kind).toSorted()).toEqual(["blocked-by", "blocks", "closes"]);
      expect(shown.sailFlagsOff.toSorted()).toEqual([`#${other.number} Second`, `#${waits.number} Waits`]);
      await moved(s, main, { projectId: project.id, to: { board: personal } });

      const B = ctxOf(s, personal);
      expect(B.services.tasks.detail(other.id).sail).toBe(false);
      expect(A.services.tasks.detail(waits.id).sail).toBe(false);
      expect(A.services.tasks.detail(waits.id).blockedBy).toEqual([]);
      expect(count(A.db, "SELECT count(*) AS n FROM tasks WHERE resolved_by_task_id IS NOT NULL")).toBe(0);
      const dropped = (db: Db, id: string) =>
        count(db, "SELECT count(*) AS n FROM logbook_entries WHERE task_id = ? AND type = 'link_dropped'", id);
      expect([dropped(B.db, other.id), dropped(A.db, waits.id), dropped(A.db, blocker.id)]).toEqual([2, 1, 2]);
    },
    TIMEOUT.timeout,
  );

  it(
    "puts the tasks into the project there when the owner says so, which needs them approved again",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const repository = "github.com/acme/app";
      const project = A.services.projects.create({ title: "App", repository });
      const task = A.services.tasks.create({
        projectId: project.id,
        title: "Approved",
      });
      A.db.prepare("UPDATE tasks SET approval_json = ? WHERE id = ?").run(
        JSON.stringify({
          at: now(),
          by: "owner",
          content: "x",
          place: "y",
          drifted: false,
          begun: false,
        }),
        task.id,
      );
      const there = B.services.projects.create({
        title: "App there",
        repository,
      });

      const shown = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(shown.existing).toEqual({
        id: there.id,
        title: "App there",
        why: "repository",
        required: true,
      });
      expect(shown.refusals.map((r) => r.kind)).toEqual(["into"]);
      expect(
        (
          await move(s, main, {
            projectId: project.id,
            to: { board: personal },
          })
        ).status,
      ).toBe(409);

      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
        into: there.id,
      });
      expect(result.projectId).toBe(there.id);
      expect(B.services.tasks.detail(task.id).projectId).toBe(there.id);
      expect(B.db.prepare("SELECT approval_json FROM tasks WHERE id = ?").get(task.id)).toEqual({
        approval_json: null,
      });
      expect(
        B.services.projects
          .list()
          .filter((p) => p.title.startsWith("App"))
          .map((p) => p.id),
      ).toEqual([there.id]);
    },
    TIMEOUT.timeout,
  );

  it(
    "keeps an approval when the project stays itself",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const project = A.services.projects.create({ title: "App" });
      const task = A.services.tasks.create({
        projectId: project.id,
        title: "Approved",
      });
      const approval = JSON.stringify({
        at: now(),
        by: "owner",
        content: "x",
        place: "y",
        drifted: false,
        begun: false,
      });
      A.db.prepare("UPDATE tasks SET approval_json = ? WHERE id = ?").run(approval, task.id);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(ctxOf(s, personal).db.prepare("SELECT approval_json FROM tasks WHERE id = ?").get(task.id)).toEqual({
        approval_json: approval,
      });
    },
    TIMEOUT.timeout,
  );

  it(
    "finds a repository's project on the other boards, for a folder that gained its remote",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const there = ctxOf(s, personal).services.projects.create({
        title: "Site",
        repository: "github.com/acme/site",
      });
      ctxOf(s, main).services.projects.create({
        title: "Site here",
        repository: "github.com/acme/site",
      });
      const elsewhere = (address: string) =>
        s.json<unknown[]>(`${REPOSITORY_ELSEWHERE_PATH}?address=${encodeURIComponent(address)}`);
      // The board asked from is left out: it has its own projects.
      expect(await elsewhere("git@github.com:acme/site.git")).toEqual([
        {
          board: { id: personal, name: "Personal" },
          project: { id: there.id, title: "Site" },
        },
      ]);
      expect(await elsewhere("github.com/acme/other")).toEqual([]);
      expect(await elsewhere("not an address")).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "puts a Cortex folder project's tasks into the project of the remote its folder gained, on the other board",
    async () => {
      const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN }, quiet);
      const main = s.host.defaultId();
      const { id: personal } = await s.host.create({ name: "Personal", color: 1 });
      const A = ctxOf(s, main);
      const engine = A.services.fleet.add({
        instanceId: randomUUID(),
        name: "engine",
        routes: [{ kind: "socket", deviceId: "engine" }],
      }).id;
      const site = A.services.projects.create({
        onMachine: { machineId: engine, folder: "/srv/site" },
      });
      A.services.projects.resolve({
        workspacePath: "/srv/site",
        machineId: engine,
        repository: "git@github.com:acme/site.git",
        origin: "git@github.com:acme/site.git",
      });
      const there = ctxOf(s, personal).services.projects.create({
        repository: "github.com/acme/site",
      });
      expect(s.host.projectMoves.repositoryElsewhere(main, "github.com/acme/site")).toEqual([
        {
          board: { id: personal, name: "Personal" },
          project: { id: there.id, title: "site" },
        },
      ]);
      const shown = s.host.projectMoves.preview(main, {
        projectId: site.id,
        board: personal,
        into: null,
      });
      expect(shown.existing).toEqual({
        id: there.id,
        title: "site",
        why: "repository",
        required: true,
      });
    },
    TIMEOUT.timeout,
  );

  it(
    "still answers a read on an archived Cortex board when the folder names a remote it hasn't kept",
    async () => {
      const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN }, quiet);
      const { id: personal } = await s.host.create({ name: "Personal", color: 1 });
      const B = ctxOf(s, personal);
      const engine = B.services.fleet.add({
        instanceId: randomUUID(),
        name: "engine",
        routes: [{ kind: "socket", deviceId: "engine" }],
      }).id;
      const site = B.services.projects.create({
        onMachine: { machineId: engine, folder: "/srv/site" },
      });
      await s.host.archive(personal);
      const archived = s.host.readable().find((b) => b.id === personal)!.ctx;
      const call = {
        workspacePath: "/srv/site",
        machineId: engine,
        origin: "github.com/acme/site",
      };
      expect(archived.services.projects.resolve(call).id).toBe(site.id);
      expect(archived.services.projects.get(site.id).onMachine?.remote).toBeNull();
    },
    TIMEOUT.timeout,
  );

  it(
    "makes a new board for it",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const A = ctxOf(s, main);
      const { project } = seed(A);
      const shown = await preview(s, main, {
        projectId: project.id,
        board: null,
      });
      expect(shown).toMatchObject({ to: null, refusals: [], renumbered: [] });
      const result = await moved(s, main, {
        projectId: project.id,
        to: { newBoard: { name: "Work", color: 40 } },
      });
      expect(result.board.name).toBe("Work");
      expect(numbers(ctxOf(s, result.board.id).db, project.id)).toEqual(["1", "2", "3"]);
    },
    TIMEOUT.timeout,
  );

  it(
    "switches recurring tasks and the project's own switches off, and leaves what every board shares",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const project = A.services.projects.create({ title: "App" });
      const at = now();
      A.db
        .prepare(
          `INSERT INTO sail_recurring (id, project_id, name, schedule_json, enabled, last_due_at, created_at, updated_at)
       VALUES ('r1', ?, 'Weekly', '{"kind":"weekly","days":[1],"time":"09:00"}', 1, ?, ?, ?)`,
        )
        .run(project.id, at, at, at);
      const custom = (name: string) =>
        A.services.customAutomations.create({
          name,
          trigger: { kind: "status_change", to: "review" },
          filters: { labels: [], excludeLabels: [] },
          action: { kind: "agent", prompt: "Go" },
        } as never).id;
      const everywhere = customAutomationKey(custom("Everywhere"));
      A.services.sail.setScope("board", null, everywhere, { mode: "on" });
      const own = customAutomationKey(custom("Own"));
      A.services.sail.setScope("project", project.id, own, { mode: "on" });
      A.services.sail.setScope("project", project.id, "start_planned", { mode: "on" });
      const shown = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(shown.switchedOff).toEqual({ recurring: 1, switches: 2 });
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      const B = ctxOf(s, personal);
      expect(B.db.prepare("SELECT enabled FROM sail_recurring WHERE id = 'r1'").get()).toEqual({ enabled: 0 });
      const modes = Object.fromEntries(
        B.services.sail.scope("project", project.id).map((switched) => [switched.automation, switched.mode]),
      );
      expect(modes).toMatchObject({ [everywhere]: "inherit", [own]: "preview", start_planned: "off" });
      // One set for every board: the one that is on everywhere goes on with it there, and there is one of each still.
      expect(
        B.services.sail.modes().find((row) => row.scopeKind === "board" && row.automation === everywhere)?.mode,
      ).toBe("on");
      expect(B.services.customAutomations.list()).toHaveLength(2);
    },
    TIMEOUT.timeout,
  );
});

describe("a moved task a machine is still to be told it lost", () => {
  /**
   * A task Main took from engine whose give-up didn't get there: the loss is Main's to tell, through Main's store on the
   * machine, which has the work, the sessions and the revocations. `engine` says how engine is now; laptop, connected,
   * holds another task of the project.
   */
  const lostOnMain = async (engine: "answers" | "fails" | "hangs" | "away") => {
    const s = await cortexHere({ ...quiet, projectMoveSettleMs: 200 });
    const main = s.host.defaultId();
    const personal = (await s.add("Personal")).id;
    const A = ctxOf(s, main);
    const B = ctxOf(s, personal);
    const { project, task } = seed(A);
    const other = A.services.tasks.create({ projectId: project.id, title: "On the laptop" });
    const machine = A.services.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d" }],
    });
    const laptop = A.services.fleet.add({
      instanceId: "laptop-1",
      name: "laptop",
      routes: [{ kind: "socket", deviceId: "l" }],
    });
    createRepos(A.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: now() });
    A.services.holds.unplace(task.id, "user", { forced: true });
    createRepos(A.db).holds.insert({ taskId: other.id, machineId: laptop.id, heldAt: now() });
    expect(A.services.holds.loss(task.id, machine.id)).not.toBeNull();
    const sent: { board: string; machine: string; path: string }[] = [];
    const never = new Promise<Response>(() => {});
    for (const [board, ctx] of [
      [main, A],
      [personal, B],
    ] as const) {
      vi.spyOn(ctx.integrations.fleet, "list").mockReturnValue({
        machines: [
          { ...machine, connection: engine === "away" ? "disconnected" : "connected" },
          { ...laptop, connection: "connected" },
        ],
      } as never);
      vi.spyOn(ctx.integrations.fleet, "request").mockImplementation(async (id, path) => {
        sent.push({ board, machine: id === machine.id ? "engine" : "laptop", path });
        if (id === machine.id && engine === "fails") throw new Error("engine didn't answer");
        if (id === machine.id && engine === "hangs" && path.endsWith("/give-up")) return never;
        return path.endsWith("/give-up")
          ? Response.json({ id: "g", stopped: [], left: [], pushed: [], branches: [], kept: [] })
          : Response.json({ kept: [] });
      });
    }
    return { s, main, personal, A, B, project, task, other, machine, laptop, sent };
  };

  it(
    "is told by the board it leaves, through that board's store on the machine, before the move ends",
    async () => {
      const { s, main, personal, A, B, project, task, machine, sent } = await lostOnMain("answers");
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(sent.filter((r) => r.machine === "engine" && r.path.endsWith("/give-up"))).toEqual([
        { board: main, machine: "engine", path: `/fleet/tasks/${task.id}/give-up` },
      ]);
      expect(A.services.holds.loss(task.id, machine.id)).toBeNull();
      // Nothing left for the new board to send through its own store, which never had the work.
      expect(B.services.holds.loss(task.id, machine.id)).toBeNull();
    },
    TIMEOUT.timeout,
  );

  it(
    "keeps the project where it is, and every task where it is, while the machine can't be told",
    async () => {
      const { s, main, personal, A, B, project, task, other, machine, laptop, sent } = await lostOnMain("fails");
      const res = await move(s, main, { projectId: project.id, to: { board: personal } });
      expect(res.status).toBe(409);
      expect(JSON.stringify(await res.json())).toContain("engine");
      expect(A.services.projects.get(project.id).title).toBe("App");
      expect(A.services.holds.loss(task.id, machine.id)).not.toBeNull();
      expect(B.services.holds.loss(task.id, machine.id)).toBeNull();
      // Nothing taken from the laptop for a move that couldn't happen.
      expect(A.services.holds.get(other.id)?.machineId).toBe(laptop.id);
      expect(sent.filter((r) => r.machine === "laptop" && r.path.startsWith("/fleet/tasks/"))).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "says so before the move when the machine is away, and takes nothing from a machine that holds a task",
    async () => {
      const { s, main, personal, A, project, other, laptop, sent } = await lostOnMain("away");
      const said = await preview(s, main, { projectId: project.id, board: personal });
      expect(JSON.stringify(said)).toContain("engine");
      expect(JSON.stringify(said)).toContain("Settings → Cortex");
      const res = await move(s, main, { projectId: project.id, to: { board: personal } });
      expect(res.status).toBe(409);
      expect(A.services.holds.get(other.id)?.machineId).toBe(laptop.id);
      expect(sent.filter((r) => r.machine === "laptop" && r.path.startsWith("/fleet/tasks/"))).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "names the machine when the task it lost is in the trash",
    async () => {
      const { s, main, personal, A, project, task } = await lostOnMain("away");
      A.services.tasks.delete([task.id], {}, "user");
      const res = await move(s, main, { projectId: project.id, to: { board: personal } });
      expect(res.status).toBe(409);
      expect(JSON.stringify(await res.json())).toContain("engine");
    },
    TIMEOUT.timeout,
  );

  it(
    "doesn't hold up another project's move while a machine is slow to answer",
    async () => {
      const { s, main, personal, A, project } = await lostOnMain("hangs");
      const empty = A.services.projects.create({ title: "Empty" });
      const first = move(s, main, { projectId: project.id, to: { board: personal } });
      const second = move(s, main, { projectId: empty.id, to: { board: personal } });
      const [a, b] = await Promise.all([first, second]);
      expect([a.status, b.status]).toEqual([409, 200]);
    },
    TIMEOUT.timeout,
  );
});

describe("a moved task's fence counts", () => {
  const counts = (ctx: AppContext, taskId: string) => [
    ctx.services.holds.fence(taskId),
    ctx.services.holds.stoppedFence(taskId),
  ];

  it(
    "go along, and come back as the highest each board reached, there and back again",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, task } = seed(A);
      A.services.holds.stopped(task.id);
      expect(counts(A, task.id)).toEqual([1, 1]);

      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(counts(B, task.id)).toEqual([1, 1]);
      B.services.holds.stopped(task.id);
      B.services.holds.stopped(task.id);
      expect(counts(B, task.id)).toEqual([3, 3]);

      await moved(s, personal, { projectId: project.id, to: { board: main } });
      expect(counts(A, task.id)).toEqual([3, 3]);
      A.services.holds.stopped(task.id);
      expect(counts(A, task.id)).toEqual([4, 4]);
    },
    TIMEOUT.timeout,
  );

  for (const [point, ends] of [
    ["started", "undone"],
    ["loaded", "finished"],
  ] as const) {
    it(
      `are kept where the project ends up when a move stopped at ${point} is ${ends}`,
      async () => {
        const s = await cortexHere({
          ...quiet,
          projectMoveCrash: (at: MovePoint) => {
            if (at === point) throw new SimulatedCrash(at);
          },
        });
        const main = s.host.defaultId();
        const personal = (await s.add("Personal")).id;
        const { project, task } = seed(ctxOf(s, main));
        // It was on Personal once, stopped there, and has been stopped more often here since.
        ctxOf(s, personal).services.holds.stopped(task.id);
        for (let i = 0; i < 3; i++) ctxOf(s, main).services.holds.stopped(task.id);
        const res = await move(s, main, { projectId: project.id, to: { board: personal } });
        expect(res.status).toBe(500);

        const again = await s.restart(quiet);
        const where = ctxOf(again, ends === "undone" ? main : personal);
        expect(counts(where, task.id)).toEqual([3, 3]);
        where.services.holds.stopped(task.id);
        expect(where.services.holds.fence(task.id)).toBe(4);
      },
      TIMEOUT.timeout,
    );
  }
});

describe("a moved task's start grants", () => {
  const grants = (ctx: Ctx, taskId: string) =>
    ctx.db
      .prepare("SELECT machine_id, fence, granted_at FROM start_grants WHERE task_id = ? ORDER BY machine_id")
      .all(taskId);
  const grant = (ctx: Ctx, taskId: string, fence: number, at: string) =>
    ctx.db
      .prepare(
        `INSERT INTO start_grants (task_id, machine_id, machine_name, fence, granted_at) VALUES (?, 'engine-id', 'engine', ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET fence = excluded.fence, granted_at = excluded.granted_at`,
      )
      .run(taskId, fence, at);

  it(
    "go along, and come back as the newest, so a move back never ends a wait early",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, task } = seed(A);
      grant(A, task.id, 1, "2026-01-05T10:00:00.000Z");

      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(grants(B, task.id)).toEqual([
        { machine_id: "engine-id", fence: 1, granted_at: "2026-01-05T10:00:00.000Z" },
      ]);
      // The board it left answers for it no more.
      expect(grants(A, task.id)).toEqual([]);
      // Granted again where it went; and an older row of it here, as one a stopped move or a backup left.
      grant(B, task.id, 2, "2026-01-05T10:05:00.000Z");
      grant(A, task.id, 1, "2026-01-05T10:01:00.000Z");

      await moved(s, personal, { projectId: project.id, to: { board: main } });
      expect(grants(A, task.id)).toEqual([
        { machine_id: "engine-id", fence: 2, granted_at: "2026-01-05T10:05:00.000Z" },
      ]);
    },
    TIMEOUT.timeout,
  );
  it(
    "hold until they run out, whatever the machine answers the board they went to",
    async () => {
      let wall = Date.parse("2026-01-05T10:00:00.000Z");
      const s = await cortexHere({ ...quiet, now: () => new Date(wall) });
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, task } = seed(A);
      const engine = A.services.fleet.add({
        instanceId: "engine-1",
        name: "engine",
        routes: [{ kind: "socket", deviceId: "d-1" }],
      });
      // engine asked this of Main's store there; its stop is owed there still.
      expect(A.services.holds.grantStart(task.id, engine.id, A.services.holds.fence(task.id))).toEqual({
        granted: true,
      });
      A.services.holds.stopped(task.id);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      // What engine's store for Personal keeps says nothing of the job in Main's.
      B.services.holds.acknowledged(task.id, engine.id, B.services.holds.fence(task.id) + 1);
      B.services.holds.cleanedUp(task.id, engine.id, B.services.holds.grantedAt(task.id, engine.id));
      expect(B.services.holds.movingTo(task.id, "laptop-id")).not.toBeNull();
      wall += START_GRANT_MS + START_GRANT_SLACK_MS;
      expect(B.services.holds.movingTo(task.id, "laptop-id")).toBeNull();
    },
    TIMEOUT.timeout,
  );

  it(
    "keep the monotonic clock's reading they were given at, so the wall clock jumping there ends none early",
    async () => {
      let wall = Date.parse("2026-01-05T10:00:00.000Z");
      let steady = 0;
      const s = await cortexHere({ ...quiet, now: () => new Date(wall), mono: () => steady });
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, task } = seed(A);
      const engine = A.services.fleet.add({
        instanceId: "engine-1",
        name: "engine",
        routes: [{ kind: "socket", deviceId: "d-1" }],
      });
      expect(A.services.holds.grantStart(task.id, engine.id, A.services.holds.fence(task.id))).toEqual({
        granted: true,
      });
      // Stopped since: engine may still start under that grant until it runs out.
      A.services.holds.stopped(task.id);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      // The wall clock jumps three minutes; seconds have passed.
      wall += 3 * 60_000;
      steady += 5_000;
      expect(B.services.holds.movingTo(task.id, "laptop-id")).not.toBeNull();
      steady += START_GRANT_MS + START_GRANT_SLACK_MS;
      expect(B.services.holds.movingTo(task.id, "laptop-id")).toBeNull();
    },
    TIMEOUT.timeout,
  );
});

describe("a moved folder project", () => {
  it(
    "has its key as its machine's row of the other board's map of folders",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const engine = A.services.fleet.add({
        instanceId: randomUUID(),
        name: "engine",
        routes: [{ kind: "socket", deviceId: "engine" }],
      }).id;
      // The server's machines are each board's (ADR 0038).
      expect(B.services.fleet.get(engine)).toBeTruthy();
      const notes = A.services.projects.create({ onMachine: { machineId: engine, folder: "/srv/notes" } });

      await moved(s, main, { projectId: notes.id, to: { board: personal } });
      expect(B.services.projectFolders.forProject(notes.id)).toMatchObject([
        { machineId: engine, path: "/srv/notes", state: "ready", seenAt: null },
      ]);
    },
    TIMEOUT.timeout,
  );
});

describe("a machine that joins while a project moves", () => {
  for (const ends of ["moved", "stays"] as const) {
    it(
      `runs the project where it is once the move ends, when it ${ends}`,
      async () => {
        // Called while the project is locked, its images copied and its rows not yet read.
        let whileLocked = () => {};
        const s = await cortexHere({
          ...quiet,
          projectMoveCrash: (at: MovePoint) => {
            if (at === "images") whileLocked();
          },
        });
        const main = s.host.defaultId();
        const personal = (await s.add("Personal")).id;
        const A = ctxOf(s, main);
        const project = A.services.projects.create({ title: "App", repository: "github.com/acme/app" });
        const task = A.services.tasks.create({
          projectId: project.id,
          title: "Ship",
          plan: { phases: [{ title: "Do", steps: [{ title: "Step" }] }] },
        });
        let engine = "";
        whileLocked = () => {
          engine = A.services.fleet.add({
            instanceId: randomUUID(),
            name: "engine",
            routes: [{ kind: "socket", deviceId: "engine" }],
          }).id;
          expect(A.services.projects.get(project.id).runOn).toBeNull();
          if (ends === "stays") throw new Error("The disk is full");
        };
        const res = await move(s, main, { projectId: project.id, to: { board: personal } });
        expect(res.ok).toBe(ends === "moved");
        expect(engine).not.toBe("");
        const { services } = ctxOf(s, ends === "moved" ? personal : main);
        expect(services.projects.get(project.id).runOn).toBe(engine);
        expect(services.tasks.summary(task.id).projectId).toBe(project.id);
        expect(services.projects.lockedForMove(project.id)).toBeNull();
      },
      TIMEOUT.timeout,
    );
  }
});

describe("a moved project's folder on machines", () => {
  /** One machine, laptop, that has the project's folder set up for the board it leaves. */
  const withMachine = (s: BoardsServer, from: string, to: string, projectId: string) => {
    const A = ctxOf(s, from);
    const B = ctxOf(s, to);
    const machine = { id: "m-1", name: "laptop" };
    for (const ctx of [A, B]) {
      vi.spyOn(ctx.integrations.fleet, "list").mockReturnValue({
        machines: [machine],
      } as never);
    }
    vi.spyOn(A.integrations.fleet, "checkouts").mockReturnValue([
      { projectId, title: "App", path: "~/code/app", state: "ready" },
    ]);
    vi.spyOn(B.integrations.fleet, "checkouts").mockReturnValue([]);
    const set = vi.spyOn(B.integrations.machineProjects, "set").mockResolvedValue({ ok: true } as never);
    const forget = vi.spyOn(A.integrations.machineProjects, "forget").mockResolvedValue(null);
    return { set, forget };
  };

  it(
    "is set up for the new board and forgotten for the old one, so the folder is one board's there",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const { project } = seed(ctxOf(s, main));
      const { set, forget } = withMachine(s, main, personal, project.id);

      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(set).toHaveBeenCalledWith("m-1", project.id, "~/code/app");
      expect(forget).toHaveBeenCalledWith("m-1", project.id);
      expect(set.mock.invocationCallOrder[0]!).toBeLessThan(forget.mock.invocationCallOrder[0]!);
      expect(result.folders).toEqual([{ machine: "laptop", done: true, note: null }]);
    },
    TIMEOUT.timeout,
  );

  it(
    "sets every machine up for the new board even when the old board's reports drop it meanwhile",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const { project } = seed(ctxOf(s, main));
      const { set, forget } = withMachine(s, main, personal, project.id);
      const machines = [
        { id: "m-1", name: "laptop" },
        { id: "m-2", name: "desk" },
      ];
      for (const board of [main, personal]) {
        vi.spyOn(ctxOf(s, board).integrations.fleet, "list").mockReturnValue({
          machines,
        } as never);
      }
      // As the old board's reconciler does: once a machine was asked to forget it, no report lists it any more.
      let forgotten = false;
      vi.spyOn(ctxOf(s, main).integrations.fleet, "checkouts").mockImplementation(() =>
        forgotten
          ? []
          : [
              {
                projectId: project.id,
                title: "App",
                path: "~/code/app",
                state: "ready",
              },
            ],
      );
      forget.mockImplementation(() => {
        forgotten = true;
        return Promise.resolve(null);
      });

      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(set.mock.calls.map(([machine]) => machine)).toEqual(["m-1", "m-2"]);
      expect(forget.mock.calls.map(([machine]) => machine)).toEqual(["m-1", "m-2"]);
      expect(result.folders.map((f) => f.machine)).toEqual(["laptop", "desk"]);
    },
    TIMEOUT.timeout,
  );

  it(
    "forgets a folder that wasn't ready without setting it up there, and lists no line for it",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const { project } = seed(ctxOf(s, main));
      const { set, forget } = withMachine(s, main, personal, project.id);
      vi.spyOn(ctxOf(s, main).integrations.fleet, "checkouts").mockReturnValue([
        {
          projectId: project.id,
          title: "App",
          path: "~/code/app",
          state: "missing",
        },
      ]);

      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(set).not.toHaveBeenCalled();
      expect(forget).toHaveBeenCalledWith("m-1", project.id);
      expect(result.folders).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "still moves when the machine is too old to forget it, and says to update it",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const { project } = seed(ctxOf(s, main));
      const { forget } = withMachine(s, main, personal, project.id);
      forget.mockResolvedValue("laptop runs a version that can't forget a project's folder; update it");

      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(result.folders).toEqual([
        {
          machine: "laptop",
          done: true,
          note: "laptop runs a version that can't forget a project's folder; update it",
        },
      ]);
      expect(ctxOf(s, personal).services.projects.get(project.id).title).toBe("App");
    },
    TIMEOUT.timeout,
  );
});

describe("a moved project and the backup", () => {
  it(
    "keeps the pointers in the backup, and an older backup doesn't bring a moved task back here",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const { project, task } = seed(A);
      const before = A.services.backup.dump();
      await moved(s, main, { projectId: project.id, to: { board: personal } });

      // The pointers and the board's record of the move are in its dump, and survive the folder form and a restore.
      const after = A.services.backup.dump();
      expect(after.moved_tasks.map((row) => row.task_id)).toContain(task.id);
      expect(after.project_moves).toMatchObject([{ side: "out", project_id: project.id }]);
      const dir = mkdtempSync(join(tmpdir(), "moves-backup-"));
      writeDumpDir(dir, after);
      const read = readDumpDir(dir);
      expect(read.moved_tasks).toEqual(after.moved_tasks);
      expect(read.project_moves).toEqual(after.project_moves);
      const restored = openDatabase(":memory:");
      loadDump(restored, read);
      expect(pointerOf(restored, task.id)?.board.id).toBe(personal);
      restored.close();
      // The board it went to records its side too.
      expect(ctxOf(s, personal).services.backup.dump().project_moves).toMatchObject([{ side: "in" }]);

      // A backup from before the move: its tasks are missing here, and the restore says where they are.
      const diff = A.services.backup.diff(before);
      const shown = diff.tasks.find((t) => t.taskId === task.id);
      expect(shown?.movedAway?.board).toEqual({
        id: personal,
        name: "Personal",
      });
      expect(() => A.services.backup.restoreTask(before, task.number, { actor: "user" })).toThrow(
        /moved with its project to the board "Personal"/,
      );
      expect(count(A.db, "SELECT count(*) AS n FROM tasks WHERE id = ?", task.id)).toBe(0);
    },
    TIMEOUT.timeout,
  );
  it(
    "restores a moved task that is on no board any more, through the stale pointer",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const { project, task } = seed(A);
      const before = A.services.backup.dump();
      const personalBefore = ctxOf(s, personal).services.backup.dump();
      await moved(s, main, { projectId: project.id, to: { board: personal } });

      // Personal goes back to before the move: the task is on no board, and Main's pointer names where it isn't.
      ctxOf(s, personal).services.backup.restoreBoard(personalBefore, { attachmentsFrom: null });
      expect(s.host.projectMoves.whereIs(main, task.id)?.now).toBeNull();
      // Its project, on no board either, comes back from Main's backup with it, and open tabs are told of it.
      expect(A.services.backup.diff(before).tasks.find((t) => t.taskId === task.id)?.movedAway).toBeNull();
      const heard: string[] = [];
      A.bus.subscribe((event) => heard.push(event.type === "project.upserted" ? event.project.id : event.type));
      // A backup whose project had a folder of a computer: Cortex keeps neither it nor its key.
      for (const row of before.projects.filter((p) => p.id === project.id)) {
        Object.assign(row, { workspace_root: "/home/someone/app", workspace_key: "/home/someone/app" });
      }
      A.services.backup.restoreTask(before, task.number, { actor: "user" });
      expect(heard).toContain(project.id);
      expect(A.db.prepare("SELECT workspace_root, workspace_key FROM projects WHERE id = ?").get(project.id)).toEqual({
        workspace_root: null,
        workspace_key: null,
      });
      expect(A.services.tasks.resolveId(task.id)).toBe(task.id);
      expect(A.services.projects.list().find((p) => p.id === project.id)?.title).toBe(project.title);
      expect(count(A.db, "SELECT count(*) AS n FROM moved_tasks WHERE task_id = ?", task.id)).toBe(0);
    },
    TIMEOUT.timeout,
  );
  it(
    "doesn't restore a task that moved on from a board restored from before it came: it is on the board it went on to",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const b = (await s.add("B")).id;
      const c = (await s.add("C")).id;
      const A = ctxOf(s, main);
      const { project, task } = seed(A);
      const before = A.services.backup.dump();
      const bBefore = ctxOf(s, b).services.backup.dump();
      await moved(s, main, { projectId: project.id, to: { board: b } });
      await moved(s, b, { projectId: project.id, to: { board: c } });
      // B goes back to before either move: Main's pointer names B, which no longer says the task went on to C.
      ctxOf(s, b).services.backup.restoreBoard(bBefore, { attachmentsFrom: null });
      expect(s.host.projectMoves.whereIs(main, task.id)?.now?.boardId).toBe(c);
      expect(A.services.backup.diff(before).tasks.find((t) => t.taskId === task.id)?.movedAway?.board).toEqual({
        id: c,
        name: "C",
      });
      expect(() => A.services.backup.restoreTask(before, task.number, { actor: "user" })).toThrow(/"C"/);
      expect(count(A.db, "SELECT count(*) AS n FROM tasks WHERE id = ?", task.id)).toBe(0);
    },
    TIMEOUT.timeout,
  );
  it(
    "doesn't restore a moved task while the board it went to can't be read: it may be there",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const added = await s.add("Personal");
      const A = ctxOf(s, main);
      const { project, task } = seed(A);
      const before = A.services.backup.dump();
      await moved(s, main, { projectId: project.id, to: { board: added.id } });
      // Personal's database is gone: it is on the list, and fails to open.
      await s.stop();
      rmSync(join(added.folder, "data.sqlite"), { force: true });
      const broken = await boardsServer(s.config, quiet);
      expect(broken.host.list().find((b) => b.id === added.id)?.state).toBe("failed");
      expect(broken.host.projectMoves.whereIs(main, task.id)).toMatchObject({ now: null, unreadable: true });
      const B = ctxOf(broken, main);
      expect(() => B.services.backup.restoreTask(before, task.number, { actor: "user" })).toThrow(
        /moved with its project/,
      );
      expect(count(B.db, "SELECT count(*) AS n FROM tasks WHERE id = ?", task.id)).toBe(0);
    },
    TIMEOUT.timeout,
  );
});

/** A tool's answer over the server's `/mcp`; a refusal starts with "! ". */
async function tool(s: BoardsServer, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await ownFetch(`${s.server.url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const { result } = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return `${result.isError ? "! " : ""}${result.content.map((part) => part.text).join("\n")}`;
}

describe("finding a task that moved", () => {
  it(
    "leads old links, numbers and agents to the task's new place",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, epic, task } = seed(A);
      // Personal has a #1 of its own, so the epic gets a new number there.
      const theirs = B.services.tasks.create({
        projectId: B.services.projects.general().id,
        title: "Buy milk",
      });
      expect([epic.number, task.number, theirs.number]).toEqual([1, 2, 1]);
      // Tabs open on either board follow the move: each board's own stream says to load it afresh.
      const heard: string[] = [];
      for (const [name, ctx] of [
        ["Main", A],
        ["Personal", B],
      ] as const) {
        ctx.bus.subscribe((event) => {
          if (event.type === "board.reset") heard.push(name);
        });
      }
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(heard.sort()).toEqual(["Main", "Personal"]);
      const epicThere = B.services.tasks.summary(epic.id);
      expect(epicThere.number).not.toBe(1);
      expect(epicThere.movedFrom).toMatchObject({ board: "Main", number: 1 });
      const page = `${s.host.scope(personal).pagePath()}/?task=`;

      // An old address of the first board, by number or by id, opens the task's page on its new board.
      const byNumber = await s.request("/?task=2");
      expect([byNumber.status, byNumber.headers.get("location")]).toEqual([302, `${page}${task.id}`]);
      const byId = await s.request(`/?task=${task.id}`);
      expect(byId.headers.get("location")).toContain(`/?task=${task.id}`);
      expect(byId.headers.get("location")).toContain(personal);

      // The old board's API says where it went, for the web app to lead there.
      const api = await s.request("/api/tasks/1");
      expect(api.status).toBe(404);
      const { error } = (await api.json()) as {
        error: { message: string; details: { movedAway: MovedAwayNow } };
      };
      expect(error.message).toBe(
        `#1 moved with its project to the board "Personal", where it is #${epicThere.number}.`,
      );
      expect(error.details.movedAway.now).toMatchObject({
        boardId: personal,
        taskId: epic.id,
      });
      // And lists what left it, for searching by the old numbers.
      const away = await s.json<MovedAwayNow[]>(MOVED_TASKS_PATH);
      expect(away.map((m) => m.pointer.number)).toEqual([1, 2, 3]);
      expect(away[0]!.now?.number).toBe(epicThere.number);

      // An agent with an old number: a number kept reaches the task, one that now names two tasks asks for the id.
      expect(await tool(s, "get_task", { task: "#2" })).toContain("Build it");
      const clash = await tool(s, "get_task", { task: "#1" });
      expect(clash).toMatch(/^! CONFLICT: #1 names two tasks: #1 moved with its project to the board "Personal"/);
      expect(clash).toContain(epic.id);
      expect(clash).toContain(theirs.id);
      // An agent whose project is on Personal means Personal's own #1, as it did before anything moved there.
      const own = await tool(s, "get_task", {
        task: "#1",
        projectId: B.services.projects.general().id,
      });
      expect(own).toContain("Buy milk");
      expect(own).not.toContain("CONFLICT");
      // An agent of the project that moved still means its old #1, so it is asked, never sent to Personal's own #1.
      const mine = await tool(s, "get_task", {
        task: "#1",
        projectId: project.id,
      });
      expect(mine).toMatch(/^! CONFLICT: #1 names two tasks/);
      expect(mine).toContain(epic.id);
      // Asked by its uuid, the renumbered epic says what it was.
      expect(await tool(s, "get_task", { task: epic.id })).toMatch(/Was #1 on the board "Main" until it moved here/);
    },
    TIMEOUT.timeout,
  );

  it(
    "asks which task an old number means when two boards each left one with it",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const work = (await s.add("Work")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, epic } = seed(A);
      const theirs = B.services.projects.create({ title: "Garden" });
      const weed = B.services.tasks.create({
        projectId: theirs.id,
        title: "Weed it",
      });
      expect([epic.number, weed.number]).toEqual([1, 1]);
      await moved(s, main, { projectId: project.id, to: { board: work } });
      await moved(s, personal, { projectId: theirs.id, to: { board: work } });
      // Work's #1 is the epic, which kept its number; the Garden task was #1 on Personal and has a new one.
      expect(ctxOf(s, work).services.tasks.summary(weed.id).number).not.toBe(1);

      for (const place of [{}, { projectId: theirs.id }, { projectId: project.id }]) {
        const answer = await tool(s, "get_task", { task: "#1", ...place });
        expect(answer).toMatch(/^! CONFLICT: #1 names two tasks/);
        expect(answer).toContain(epic.id);
        expect(answer).toContain(weed.id);
      }
    },
    TIMEOUT.timeout,
  );
  it(
    "follows an old machine number whose prefix holds a digit, as #E27 may be E2's 7",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const A = ctxOf(s, main);
      const project = A.services.projects.create({ title: "Demo" });
      const task = A.services.tasks.create({ title: "Old machine task", projectId: project.id });
      A.db.prepare("UPDATE tasks SET number_prefix = 'E2', number = 7 WHERE id = ?").run(task.id);
      expect(A.services.tasks.resolveId("#E27")).toBe(task.id);
      await moved(s, main, { projectId: project.id, to: { newBoard: { name: "New", color: 120 } } });
      expect(s.host.projectMoves.whereIs(main, "#E27")?.now?.taskId).toBe(task.id);
    },
    TIMEOUT.timeout,
  );
});

describe("what stands in the way", () => {
  it(
    "refuses General, the same board, an archived board, tasks already there and work going on, changing nothing",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const old = (await s.add("Old")).id;
      await s.request(`/api/boards/${old}/archive`, { method: "POST" });
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project, task } = seed(A);
      const general = A.services.projects.general().id;
      const before = [snapshot(A.db), snapshot(B.db)];

      const kinds = async (body: Record<string, unknown>) => (await preview(s, main, body)).refusals.map((r) => r.kind);
      expect(await kinds({ projectId: general, board: personal })).toEqual(["general"]);
      expect(await kinds({ projectId: project.id, board: main })).toEqual(["same-board"]);
      expect(await kinds({ projectId: project.id, board: old })).toEqual(["board"]);

      // Work going on for one of its tasks.
      const run = randomUUID();
      A.db
        .prepare(
          `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'busy', 'running', 'working', ?, ?)`,
        )
        .run(run, SAIL_START_PLANNED, task.id, project.id, now(), now());
      const busy = await preview(s, main, {
        projectId: project.id,
        board: personal,
      });
      expect(busy.refusals.map((r) => r.kind)).toEqual(["running"]);
      expect(busy.refusals[0]!.items[0]).toContain(`#${task.number} Build it`);
      const refused = await move(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("Agents are at work");
      A.db.prepare("DELETE FROM sail_runs WHERE id = ?").run(run);

      // A task of it on the other board already, as a backup put it there.
      B.db.prepare("PRAGMA foreign_keys = OFF").run();
      B.db
        .prepare(
          `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
       VALUES (?, 99, ?, 'Copy', 'backlog', 'a0', 'user', ?, ?, ?)`,
        )
        .run(task.id, B.services.projects.general().id, now(), now(), now());
      B.db.prepare("PRAGMA foreign_keys = ON").run();
      expect(await kinds({ projectId: project.id, board: personal })).toEqual(["tasks-there"]);
      expect(
        (
          await move(s, main, {
            projectId: project.id,
            to: { board: personal },
          })
        ).status,
      ).toBe(409);
      B.db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);

      expect([snapshot(A.db), snapshot(B.db)]).toEqual(before);
      expect(s.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "moves once when asked twice at once, and says where it went the second time",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const { project } = seed(ctxOf(s, main));
      const [first, second] = await Promise.all([
        move(s, main, { projectId: project.id, to: { board: personal } }),
        move(s, main, { projectId: project.id, to: { board: personal } }),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(409);
      expect(await second.text()).toContain('moved to the board \\"Personal\\"');
      expect(numbers(ctxOf(s, personal).db, project.id)).toEqual(["1", "2", "3"]);
    },
    TIMEOUT.timeout,
  );

  it(
    "keeps the project read-only while it moves",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const A = ctxOf(s, main);
      const project = A.services.projects.create({ title: "App" });
      A.services.projects.lockForMove(project.id, "It is moving");
      expect(() => A.services.tasks.create({ projectId: project.id, title: "New" })).toThrow("It is moving");
      expect(() => A.services.projects.update(project.id, { title: "Renamed" })).toThrow("It is moving");
      A.services.projects.lockForMove(project.id, null);
      // Its tasks can't leave it either: not to the trash, out of it for good, or into another project.
      const [kept, trashed] = ["Kept", "Trashed"].map((title) =>
        A.services.tasks.create({ projectId: project.id, title }),
      );
      A.services.tasks.delete([trashed!.id], {}, "user");
      const other = A.services.projects.create({ title: "Other" });
      A.services.projects.lockForMove(project.id, "It is moving");
      expect(() => A.services.tasks.delete([kept!.id], {}, "user")).toThrow("It is moving");
      expect(() => A.services.tasks.purge([trashed!.id], "user")).toThrow("It is moving");
      expect(() => A.services.tasks.update(kept!.id, { projectId: other.id }, "user")).toThrow("It is moving");
      expect(A.services.tasks.summary(kept!.id).projectId).toBe(project.id);
      expect(A.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(trashed!.id)).toBeDefined();
      // Another project's tasks are its own business.
      expect(A.services.tasks.create({ projectId: other.id, title: "Elsewhere" }).title).toBe("Elsewhere");
      A.services.projects.lockForMove(project.id, null);
      expect(A.services.tasks.create({ projectId: project.id, title: "New" }).title).toBe("New");
    },
    TIMEOUT.timeout,
  );
});

describe("a move the server stopped in", () => {
  const crashing = (point: MovePoint) => ({
    ...quiet,
    projectMoveCrash: (at: MovePoint) => {
      if (at === point) throw new SimulatedCrash(at);
    },
  });

  for (const [point, ends] of [
    ["started", "undone"],
    ["images", "undone"],
    ["loaded", "finished"],
    ["removed", "finished"],
  ] as const) {
    it(
      `is ${ends} at the next start when it stopped at ${point}`,
      async () => {
        const s = await cortexHere(crashing(point));
        const main = s.host.defaultId();
        const personal = (await s.add("Personal")).id;
        const A = ctxOf(s, main);
        const { project, task } = seed(A);
        const image = addImage(s, main, task.id);
        expect(
          (
            await move(s, main, {
              projectId: project.id,
              to: { board: personal },
            })
          ).status,
        ).toBe(500);
        const [onMain, onPersonal] = [image.path(main), image.path(personal)];

        const again = await s.restart(quiet);
        const onA = count(ctxOf(again, main).db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id);
        const onB = count(
          ctxOf(again, personal).db,
          "SELECT count(*) AS n FROM tasks WHERE project_id = ?",
          project.id,
        );
        expect([onA, onB]).toEqual(ends === "undone" ? [3, 0] : [0, 3]);
        expect(existsSync(onMain)).toBe(ends === "undone");
        expect(existsSync(onPersonal)).toBe(ends === "finished");
        expect(again.host.store.projectMoves.open()).toEqual([]);
        // It can be changed again where it is.
        const where = ends === "undone" ? main : personal;
        expect(
          ctxOf(again, where).services.tasks.create({
            projectId: project.id,
            title: "After",
          }).title,
        ).toBe("After");
      },
      TIMEOUT.timeout,
    );
  }

  it(
    "finishes a stopped move whose task was purged on the other board in between",
    async () => {
      const s = await cortexHere(crashing("loaded"));
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const { project, task } = seed(ctxOf(s, main));
      expect(
        (
          await move(s, main, {
            projectId: project.id,
            to: { board: personal },
          })
        ).status,
      ).toBe(500);
      const B = ctxOf(s, personal);
      B.services.tasks.delete([task.id], {}, "user");
      B.services.tasks.purge([task.id], "user");

      const again = await s.restart(quiet);
      const A = ctxOf(again, main).db;
      expect(count(A, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(0);
      expect(count(A, "SELECT count(*) AS n FROM moved_tasks")).toBe(2);
      expect(count(A, "SELECT count(*) AS n FROM moved_tasks WHERE task_id = ?", task.id)).toBe(0);
      expect(again.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "keeps the old board's copy locked while a stopped move waits for the other board, and loses nothing",
    async () => {
      const s = await cortexHere(crashing("loaded"));
      const main = s.host.defaultId();
      const personal = await s.add("Personal");
      const { project, task } = seed(ctxOf(s, main));
      expect(
        (
          await move(s, main, {
            projectId: project.id,
            to: { board: personal.id },
          })
        ).status,
      ).toBe(500);
      await s.stop();
      // The other board can't be opened at the next start, so the move waits; the board it left runs meanwhile.
      const file = join(personal.folder, "data.sqlite");
      renameSync(file, `${file}.away`);
      const waiting = await boardsServer(s.config, quiet);
      const A = ctxOf(waiting, main);
      expect(() => A.services.tasks.create({ projectId: project.id, title: "Lost?" })).toThrow(/being moved/);
      expect(() => A.services.tasks.delete([task.id], {}, "user")).toThrow(/being moved/);
      await waiting.stop();
      renameSync(`${file}.away`, file);

      const again = await waiting.restart(quiet);
      const onB = ctxOf(again, personal.id).db;
      expect(count(onB, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(3);
      expect(count(ctxOf(again, main).db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(0);
      expect(again.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "keeps a task added where the project was after the move stopped, instead of removing it unmoved",
    async () => {
      const s = await cortexHere(crashing("loaded"));
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const { project } = seed(A);
      expect(
        (
          await move(s, main, {
            projectId: project.id,
            to: { board: personal },
          })
        ).status,
      ).toBe(500);
      // As if the lock had been lost: a task the other board never got.
      A.services.projects.lockForMove(project.id, null);
      const late = A.services.tasks.create({
        projectId: project.id,
        title: "Late",
      });

      const again = await s.restart(quiet);
      const onA = ctxOf(again, main);
      expect(onA.services.tasks.summary(late.id).title).toBe("Late");
      expect(count(onA.db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(4);
      expect(again.host.store.projectMoves.open()).toHaveLength(1);
      // The lock says how to keep this copy instead, and doing so ends the move.
      expect(onA.services.projects.lockedForMove(project.id)).toMatch(/being moved.*delete the project on "Personal"/);
      ctxOf(again, personal).services.projects.delete(project.id);

      const kept = await again.restart(quiet);
      const here = ctxOf(kept, main);
      expect(kept.host.store.projectMoves.open()).toEqual([]);
      expect(here.services.projects.lockedForMove(project.id)).toBeNull();
      expect(count(here.db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(4);
      expect(here.services.tasks.create({ projectId: project.id, title: "After" }).title).toBe("After");
    },
    TIMEOUT.timeout,
  );

  it(
    "ends a held move into a project there by its tasks, leaving that project's own tasks alone",
    async () => {
      const s = await cortexHere(crashing("loaded"));
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const repository = "github.com/acme/app";
      const project = A.services.projects.create({ title: "App", repository });
      const came = ["One", "Two"].map((title) => A.services.tasks.create({ projectId: project.id, title }));
      const there = B.services.projects.create({
        title: "App there",
        repository,
      });
      const own = B.services.tasks.create({
        projectId: there.id,
        title: "Theirs",
      });
      const res = await move(s, main, {
        projectId: project.id,
        to: { board: personal },
        into: there.id,
      });
      expect(res.status).toBe(500);
      // As if the lock had been lost: a task the other board never got holds the move at the next start.
      A.services.projects.lockForMove(project.id, null);
      A.services.tasks.create({ projectId: project.id, title: "Late" });

      const held = await s.restart(quiet);
      const onA = ctxOf(held, main);
      expect(onA.services.projects.lockedForMove(project.id)).toMatch(
        /delete for good \(trash, then empty it\) the tasks that came into "App there" on "Personal"/,
      );
      const onB = ctxOf(held, personal);
      const ids = came.map((t) => t.id);
      onB.services.tasks.delete(ids, {}, "user");
      onB.services.tasks.purge(ids, "user");

      const kept = await held.restart(quiet);
      const here = ctxOf(kept, main);
      expect(kept.host.store.projectMoves.open()).toEqual([]);
      expect(here.services.projects.lockedForMove(project.id)).toBeNull();
      expect(count(here.db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(3);
      expect(ctxOf(kept, personal).services.tasks.summary(own.id).projectId).toBe(there.id);
    },
    TIMEOUT.timeout,
  );

  for (const point of ["started", "loaded"] as const) {
    it(
      `gives the project back where it was when the board a move stopped at ${point} went to is deleted`,
      async () => {
        const s = await cortexHere(crashing(point));
        const main = s.host.defaultId();
        const personal = await s.add("Personal");
        const { project } = seed(ctxOf(s, main));
        expect(
          (
            await move(s, main, {
              projectId: project.id,
              to: { board: personal.id },
            })
          ).status,
        ).toBe(500);
        await s.stop();
        // The board it went to won't open, and the owner deletes it.
        const file = join(personal.folder, "data.sqlite");
        renameSync(file, `${file}.away`);
        const waiting = await boardsServer(s.config, quiet);
        await waiting.host.delete(personal.id, "Personal");

        const again = await waiting.restart(quiet);
        const A = ctxOf(again, main);
        expect(again.host.store.projectMoves.open()).toEqual([]);
        expect(A.services.projects.lockedForMove(project.id)).toBeNull();
        expect(count(A.db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id)).toBe(3);
        expect(A.services.tasks.create({ projectId: project.id, title: "After" }).title).toBe("After");
      },
      TIMEOUT.timeout,
    );
  }

  it(
    "undoes a move whose write on the other board fails, and leaves both boards as they were",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const B = ctxOf(s, personal);
      const { project } = seed(A);
      const before = [snapshot(A.db), snapshot(B.db)];
      // As a full disk would: the other board's database refuses the write.
      B.db.exec(
        "CREATE TRIGGER no_room BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
      );
      const res = await move(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(res.status).toBe(500);
      expect(await res.text()).toContain("disk is full");
      B.db.exec("DROP TRIGGER no_room");
      expect([snapshot(A.db), snapshot(B.db)]).toEqual(before);
      expect(s.host.store.projectMoves.open()).toEqual([]);
      expect(A.services.projects.lockedForMove(project.id)).toBeNull();
    },
    TIMEOUT.timeout,
  );

  it(
    "deletes the board it made for the move when the move is undone",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const { project } = seed(ctxOf(s, main));
      const create = s.host.create.bind(s.host);
      // The new board's database refuses the write, as a full disk would.
      vi.spyOn(s.host, "create").mockImplementation(async (...args) => {
        const board = await create(...args);
        ctxOf(s, board.id).db.exec(
          "CREATE TRIGGER no_room BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
        );
        return board;
      });
      const res = await move(s, main, {
        projectId: project.id,
        to: { newBoard: { name: "Work", color: 3 } },
      });
      expect(res.status).toBe(500);
      expect(s.host.all().map((b) => b.name)).not.toContain("Work");
      expect(s.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "moves the row of an image whose file is missing, and says so",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const personal = (await s.add("Personal")).id;
      const A = ctxOf(s, main);
      const { project, task } = seed(A);
      addImage(s, main, task.id, { file: false });
      expect((await preview(s, main, { projectId: project.id, board: personal })).missingImages).toBe(1);
      const result = await moved(s, main, {
        projectId: project.id,
        to: { board: personal },
      });
      expect(result.images).toEqual({ copied: 0, missing: 1 });
      expect(count(ctxOf(s, personal).db, "SELECT count(*) AS n FROM task_attachments")).toBe(1);
    },
    TIMEOUT.timeout,
  );
});
