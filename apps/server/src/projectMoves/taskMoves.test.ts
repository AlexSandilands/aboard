import { randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  PROJECT_MOVES_PATH,
  SAIL_START_PLANNED,
  TASK_MOVES_PATH,
  type MovedAwayNow,
  type TaskMovePreview,
  type TaskMoveResult,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import {
  addImage,
  ageLinks,
  cortexHere,
  count,
  crashing,
  ctxOf,
  now,
  pathOf,
  quiet,
  seed,
  snapshot,
  TIMEOUT,
  tool,
  type Ctx,
} from "../test/projectMoves.ts";
import { TABLE_RULES } from "./tables.ts";

afterEach(stopServers);

const preview = (s: BoardsServer, from: string, body: Record<string, unknown>) =>
  s.json<TaskMovePreview>(`${pathOf(s, from)}${TASK_MOVES_PATH}/preview`, { method: "POST", json: body });
/** As the dialog does: with what the preview said of where the tasks go, unless `body` has it. */
const move = async (s: BoardsServer, from: string, body: Record<string, unknown>) => {
  const { assigned = "" } = await preview(s, from, body).catch((): Partial<TaskMovePreview> => ({}));
  return s.request(`${pathOf(s, from)}${TASK_MOVES_PATH}`, { method: "POST", json: { assigned, ...body } });
};
const moved = async (s: BoardsServer, from: string, body: Record<string, unknown>) => {
  const res = await move(s, from, body);
  if (!res.ok) throw new Error(`The move answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as TaskMoveResult;
};

/** Two boards that each have a project of the same repository, and one of `seed`'s on the first. */
async function twoBoards(overrides: Parameters<typeof cortexHere>[0] = quiet) {
  const s = await cortexHere(overrides);
  const main = s.host.defaultId();
  const { id: personal, folder } = await s.add("Personal");
  const [A, B] = [ctxOf(s, main), ctxOf(s, personal)];
  const seeded = seed(A);
  A.services.projects.update(seeded.project.id, { repository: "github.com/acme/app" });
  const there = B.services.projects.create({ title: "App there" });
  B.services.projects.update(there.id, { repository: "github.com/acme/app" });
  return { s, main, personal, folder, A, B, there, ...seeded };
}

type Tables = Map<string, string[]>;
/** Every row of a board's tables, by table. */
const rowsOf = (db: Db): Tables =>
  new Map(
    Object.keys(TABLE_RULES).map((table) => [
      table,
      (db.prepare(`SELECT * FROM "${table}"`).all() as unknown[]).map((row) => JSON.stringify(row)).sort(),
    ]),
  );
/** The rows `a` has and `b` doesn't, for the tables where there are any. */
const minus = (a: Tables, b: Tables): Record<string, Array<Record<string, unknown>>> =>
  Object.fromEntries(
    [...a].flatMap(([table, rows]) => {
      const other = new Set(b.get(table));
      const only = rows.filter((row) => !other.has(row)).map((row) => JSON.parse(row) as Record<string, unknown>);
      return only.length > 0 ? [[table, only]] : [];
    }),
  );
const entries = (db: Db, taskId: string): Array<Record<string, unknown>> =>
  (
    db.prepare("SELECT type, payload_json FROM logbook_entries WHERE task_id = ? ORDER BY id").all(taskId) as Array<{
      type: string;
      payload_json: string;
    }>
  ).map(({ type, payload_json }) => ({ type, ...(JSON.parse(payload_json) as Record<string, unknown>) }));
const last = (db: Db, taskId: string, type: string) => entries(db, taskId).findLast((e) => e.type === type);
const has = (ctx: Ctx, taskId: string) => count(ctx.db, "SELECT count(*) AS n FROM tasks WHERE id = ?", taskId) === 1;

/** What a move of `seed`'s "Build it" takes along, besides its image and what is added for the move. */
const BUILD_IT = {
  tasks: 1,
  plan_phases: 1,
  plan_steps: 2,
  task_links: 1,
  task_labels: 1,
  task_reviews: 1,
  review_findings: 1,
  sail_runs: 1,
  session_usage: 1,
  session_usage_cursor: 1,
};

describe("moving tasks to another board", () => {
  it(
    "takes one task's rows and no others, into the project of its repository",
    async () => {
      const { s, main, personal, A, B, project, there, task, epic, other } = await twoBoards();
      A.services.recurring.create(project.id, {
        name: "Weekly",
        taskTitle: "Check",
        schedule: { kind: "weekly", days: [1], time: "09:00" },
      });
      const image = addImage(s, main, task.id);
      A.db.prepare("UPDATE tasks SET sail = 1, approval_json = '{}' WHERE id = ?").run(task.id);
      const [beforeA, beforeB] = [rowsOf(A.db), rowsOf(B.db)];

      const shown = await preview(s, main, { taskIds: [task.id], board: personal });
      const label = `#${task.number} Build it`;
      expect(shown).toMatchObject({
        from: { id: main },
        to: { id: personal, name: "Personal" },
        tasks: [label],
        refusals: [],
        projects: [
          {
            id: project.id,
            title: "App",
            tasks: 1,
            into: { id: there.id },
            match: { id: there.id, why: "repository" },
          },
        ],
        images: 1,
        missingImages: 0,
        sailOff: [label],
        renumbered: [],
      });
      expect(shown.targets.map((t) => t.id)).toContain(there.id);
      expect([rowsOf(A.db), rowsOf(B.db)]).toEqual([beforeA, beforeB]);

      const result = await moved(s, main, { taskIds: [task.id], board: personal });
      expect(result).toMatchObject({
        board: { id: personal, name: "Personal", path: `/b/${personal}/` },
        tasks: [{ taskId: task.id, title: "Build it", from: `#${task.number}`, to: `#${task.number}` }],
        images: { copied: 1, missing: 0 },
      });

      const [afterA, afterB] = [rowsOf(A.db), rowsOf(B.db)];
      const [gone, came] = [minus(beforeA, afterA), minus(afterB, beforeB)];
      for (const [table, n] of Object.entries({ ...BUILD_IT, task_attachments: 1 })) {
        expect([table, came[table]?.length]).toEqual([table, n]);
        // On the board it left, its epic's own row changes as it follows the tasks it has left.
        const left = gone[table]!.filter((row) => row.id !== epic.id);
        expect([table, left.length]).toEqual([table, n]);
        // Only these two change on the way: the task's project and flags, and the project a run names.
        const changes = table === "tasks" || table === "sail_runs";
        expect([table, changes || JSON.stringify(came[table]) === JSON.stringify(left)]).toEqual([table, true]);
      }
      // The other tasks and everything of the project are as they were: the project, its rule, its switch, its pause.
      expect(afterA.get("tasks")!.filter((row) => row.includes(other.id))).toEqual(
        beforeA.get("tasks")!.filter((row) => row.includes(other.id)),
      );
      for (const table of ["projects", "sail_recurring", "sail_settings", "sail_auto_pauses", "label_colors"]) {
        expect([table, afterA.get(table)]).toEqual([table, beforeA.get(table)]);
      }
      expect(beforeA.get("sail_recurring")).toHaveLength(1);
      for (const table of ["projects", "sail_recurring", "sail_settings", "sail_auto_pauses"]) {
        expect([table, afterB.get(table)]).toEqual([table, beforeB.get(table)]);
      }
      // And the other board lost nothing.
      expect(Object.keys(minus(beforeB, afterB)).filter((t) => t !== "counters")).toEqual([]);

      const [row] = came.tasks!;
      expect(row).toMatchObject({ project_id: there.id, sail: 0, approval_json: null, parent_id: null });
      expect(came.sail_runs![0]).toMatchObject({ task_id: task.id, project_id: there.id });
      expect(B.services.tasks.detail(task.id).phases[0]!.steps.map((step) => step.title)).toEqual([
        "Step one",
        "Step two",
      ]);
      expect([existsSync(image.path(main)), existsSync(image.path(personal))]).toEqual([false, true]);
      expect(last(B.db, task.id, "project_moved")).toMatchObject({
        from: "Main",
        to: "Personal",
        into: "App there",
        alone: true,
        sailOff: true,
      });
    },
    TIMEOUT.timeout,
  );

  it(
    "takes tasks of several projects at once, General's to General, each where the owner said",
    async () => {
      const { s, main, personal, A, B, project, there, task, other } = await twoBoards();
      const errand = A.services.tasks.create({ projectId: A.services.projects.general().id, title: "Errand" });
      const blog = A.services.projects.create({ title: "Blog" });
      const post = A.services.tasks.create({ projectId: blog.id, title: "Post" });
      const notes = B.services.projects.create({ title: "Notes" });
      const taskIds = [task.id, other.id, errand.id, post.id];

      const shown = await preview(s, main, { taskIds, board: personal });
      const general = B.services.projects.general().id;
      const placed = Object.fromEntries(shown.projects.map((p) => [p.title, [p.tasks, p.into?.id, p.match?.why]]));
      expect(placed).toEqual({
        App: [2, there.id, "repository"],
        Blog: [1, undefined, undefined],
        General: [1, general, "general"],
      });
      // Nothing there is Blog, so nothing goes until the owner says where its tasks go.
      const before = [snapshot(A.db), snapshot(B.db)];
      const refused = await move(s, main, { taskIds, board: personal });
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("Blog");
      expect([snapshot(A.db), snapshot(B.db)]).toEqual(before);

      const into = { [blog.id]: notes.id, [project.id]: general };
      const again = await preview(s, main, { taskIds, board: personal, into });
      expect(again.projects.find((p) => p.id === project.id)).toMatchObject({
        into: { id: general },
        match: { id: there.id },
      });
      const result = await moved(s, main, { taskIds, board: personal, into });
      expect(result.tasks).toHaveLength(4);
      const projectOf = (id: string) => B.services.tasks.summary(id).projectId;
      expect(taskIds.map(projectOf)).toEqual([general, general, general, notes.id]);
      expect(taskIds.map((id) => has(A, id))).toEqual([false, false, false, false]);
      expect(A.services.projects.get(blog.id).title).toBe("Blog");
    },
    TIMEOUT.timeout,
  );

  it(
    "clears a machine and a branch the project there can't have, and keeps what it can",
    async () => {
      const { s, main, personal, A, B, project, task, other } = await twoBoards();
      A.db.prepare("UPDATE tasks SET target_branch = 'release/2' WHERE id = ?").run(task.id);
      A.db.prepare("UPDATE tasks SET run_on = 'gone-machine' WHERE id = ?").run(other.id);
      const general = B.services.projects.general().id;
      const shown = await preview(s, main, { taskIds: [task.id, other.id], board: personal });
      expect(shown.machinesCleared).toEqual([`#${other.number} Second`]);

      await moved(s, main, { taskIds: [task.id], board: personal });
      expect(B.services.tasks.detail(task.id).targetBranch).toBe("release/2");
      await moved(s, main, { taskIds: [other.id], board: personal, into: { [project.id]: general } });
      expect(B.db.prepare("SELECT run_on FROM tasks WHERE id = ?").get(other.id)).toEqual({ run_on: null });
      expect(last(B.db, other.id, "project_moved")).toMatchObject({ machineCleared: true });

      // General has no repository, so a branch of the old one means nothing there.
      const third = A.services.tasks.create({ projectId: project.id, title: "Third", targetBranch: "release/2" });
      await moved(s, main, { taskIds: [third.id], board: personal, into: { [project.id]: general } });
      expect(B.services.tasks.detail(third.id).targetBranch).toBeNull();
      expect(last(B.db, third.id, "target_changed")).toMatchObject({ from: "release/2", to: null });
    },
    TIMEOUT.timeout,
  );
});

describe("what the project keeps when its tasks move", () => {
  it(
    "leaves what Review PRs knows of a pull request, which waits for the owner's approval there still",
    async () => {
      const { s, main, personal, A, B, project } = await twoBoards();
      const url = "https://github.com/acme/app/pull/9";
      const card = A.services.tasks.create({
        projectId: project.id,
        title: "Review PR #9: Theirs",
        manual: true,
        links: [{ value: url }],
      });
      ageLinks(A.db);
      A.services.repoPrReviews.reviewed({
        closes: null,
        handoff: null,
        state: {
          host: "github.com",
          repo: "acme/app",
          number: 9,
          projectId: project.id,
          url,
          title: "Theirs",
          author: "mara-k",
          headOid: "4f1c2e9a0b7d3c5e8f6a1b2c3d4e5f6a7b8c9d0e",
          round: 1,
          outcome: "ready",
          reason: "gate",
          reasonDetail: "touches sensitive paths",
          handoffCommentId: null,
          handoffCommentUrl: null,
          readySince: now(),
          updatedAt: now(),
        },
      });
      A.db.prepare("UPDATE repo_pr_reviews SET task_id = ?").run(card.id);

      await moved(s, main, {
        taskIds: [card.id],
        board: personal,
        into: { [project.id]: B.services.projects.general().id },
      });
      expect(has(B, card.id)).toBe(true);
      expect(A.services.repoPrReviews.ready()).toMatchObject([{ number: 9, projectId: project.id, taskId: null }]);
      expect(count(B.db, "SELECT count(*) AS n FROM repo_pr_reviews")).toBe(0);
    },
    TIMEOUT.timeout,
  );
});

/** The titles of a project's Backlog in the board's order, and whether any two cards share a place. */
const backlog = (db: Db, projectId: string) => {
  const rows = db
    .prepare("SELECT title, position FROM tasks WHERE project_id = ? AND status = 'backlog' ORDER BY position, title")
    .all(projectId) as Array<{ title: string; position: string }>;
  return { titles: rows.map((r) => r.title), shared: new Set(rows.map((r) => r.position)).size < rows.length };
};

describe("the places of tasks that go into a project already there", () => {
  it(
    "come after the cards there, in the order they had, when they move alone",
    async () => {
      const { s, main, personal, A, B, there } = await twoBoards();
      const source = A.services.projects.create({ title: "Small" });
      for (const title of ["One", "Two", "Three"]) A.services.tasks.create({ projectId: source.id, title });
      for (const title of ["Theirs 1", "Theirs 2"]) B.services.tasks.create({ projectId: there.id, title });
      const [one, two, three] = ["One", "Two", "Three"].map((title) =>
        A.services.tasks.summaries({ projectId: source.id }).find((t) => t.title === title)!,
      );
      // Not the order they were made in, and places Personal's own cards have as well.
      A.services.tasks.move(three!.id, { status: "backlog", beforeId: one!.id }, "user");
      const before = backlog(A.db, source.id).titles;
      expect(before.indexOf("Three")).toBeLessThan(before.indexOf("One"));
      const theirs = backlog(B.db, there.id).titles;
      const body = { board: personal, into: { [source.id]: there.id } };
      await moved(s, main, { taskIds: [one!.id, two!.id, three!.id], ...body });
      expect(backlog(B.db, there.id)).toEqual({ titles: [...theirs, ...before], shared: false });
    },
    TIMEOUT.timeout,
  );

  it(
    "come after the cards there when their whole project goes into it",
    async () => {
      const { s, main, personal, A, B, there } = await twoBoards();
      const source = A.services.projects.create({ title: "Small", repository: "github.com/acme/small" });
      B.services.projects.update(there.id, { repository: "github.com/acme/small" });
      for (const title of ["One", "Two"]) A.services.tasks.create({ projectId: source.id, title });
      for (const title of ["Theirs 1", "Theirs 2"]) B.services.tasks.create({ projectId: there.id, title });
      const [before, theirs] = [backlog(A.db, source.id).titles, backlog(B.db, there.id).titles];
      const res = await s.request(`${pathOf(s, main)}${PROJECT_MOVES_PATH}`, {
        method: "POST",
        json: { projectId: source.id, to: { board: personal }, into: there.id },
      });
      expect(res.status).toBe(200);
      expect(backlog(B.db, there.id)).toEqual({ titles: [...theirs, ...before], shared: false });
    },
    TIMEOUT.timeout,
  );
});

describe("the links of tasks that move", () => {
  it(
    "stay between tasks that move together, and go with tasks that stay, in the same or another project",
    async () => {
      const { s, main, personal, A, B, project, epic, task } = await twoBoards();
      const make = (title: string, more: { projectId?: string; blockedBy?: string[] } = {}) =>
        A.services.tasks.create({ projectId: project.id, title, ...more });
      const elsewhere = A.services.projects.create({ title: "Elsewhere" });
      const first = make("First");
      const second = make("Second one", { blockedBy: [first.id] });
      const stays = make("Stays", { blockedBy: [second.id] });
      const far = make("Far", { projectId: elsewhere.id });
      A.services.tasks.update(first.id, { addBlockedBy: [far.id] }, "user");
      A.services.tasks.close(second.id, { resolution: "duplicate", byTaskId: stays.id }, "user");
      A.services.tasks.close(far.id, { resolution: "completed", byTaskId: first.id }, "user");
      A.services.tasks.update(first.id, { epicId: epic.id }, "user");
      A.db.prepare("UPDATE tasks SET sail = 1, status = 'planned' WHERE id = ?").run(stays.id);
      A.db.prepare("UPDATE tasks SET status = 'planned', resolution = NULL WHERE id = ?").run(second.id);

      const shown = await preview(s, main, { taskIds: [first.id, second.id], board: personal });
      const n = (t: { number: number; title: string }) => `#${t.number} ${t.title}`;
      const lost = shown.lostLinks.map((l) => `${l.task} ${l.kind} ${l.other} (${l.otherProject})`).sort();
      expect(lost).toEqual(
        [
          `${n(first)} blocked-by ${n(far)} (Elsewhere)`,
          `${n(first)} closes ${n(far)} (Elsewhere)`,
          `${n(first)} epic ${n(epic)} (App)`,
          `${n(second)} blocks ${n(stays)} (App)`,
          `${n(second)} closed-by ${n(stays)} (App)`,
        ].sort(),
      );
      // It loses a blocker that isn't done, so it mustn't start by itself now.
      expect(shown.sailFlagsOff).toEqual([n(stays)]);

      await moved(s, main, { taskIds: [first.id, second.id], board: personal });
      expect(B.db.prepare("SELECT blocker_id, blocked_id FROM task_relations").all()).toEqual([
        { blocker_id: first.id, blocked_id: second.id },
      ]);
      expect(
        B.db.prepare("SELECT parent_id, resolved_by_task_id FROM tasks WHERE id IN (?, ?)").all(first.id, second.id),
      ).toEqual([
        { parent_id: null, resolved_by_task_id: null },
        { parent_id: null, resolved_by_task_id: null },
      ]);
      expect(count(A.db, "SELECT count(*) AS n FROM task_relations WHERE blocker_id = ?", second.id)).toBe(0);
      expect(A.db.prepare("SELECT resolved_by_task_id AS by FROM tasks WHERE id = ?").get(far.id)).toEqual({
        by: null,
      });
      expect(A.db.prepare("SELECT sail FROM tasks WHERE id = ?").get(stays.id)).toEqual({ sail: 0 });
      // The epic keeps its other task and says which one it lost; what stays says so too.
      expect(A.services.tasks.detail(epic.id).children.map((t) => t.id)).toEqual([task.id]);
      const dropped = (db: Db, id: string) =>
        entries(db, id)
          .filter((e) => e.type === "link_dropped")
          .map((e) => `${String(e.kind)} ${String(e.task)} ${String(e.board)}`)
          .sort();
      expect(dropped(B.db, first.id)).toEqual(
        [`blocked-by ${far.number} Main`, `closes ${far.number} Main`, `epic ${epic.number} Main`].sort(),
      );
      expect(dropped(A.db, epic.id)).toEqual([`epic-task ${first.number} Personal`]);
      expect(dropped(A.db, stays.id)).toEqual(
        [`blocked-by ${second.number} Personal`, `closes ${second.number} Personal`].sort(),
      );
    },
    TIMEOUT.timeout,
  );

  it(
    "leaves an epic to follow the tasks it has left",
    async () => {
      const { s, main, personal, A, epic, project } = await twoBoards();
      const open = A.services.tasks.create({ projectId: project.id, title: "Open", epicId: epic.id });
      expect(A.services.tasks.summary(epic.id).status).not.toBe("done");
      await moved(s, main, { taskIds: [open.id], board: personal });
      expect(A.services.tasks.summary(epic.id).status).toBe("done");
    },
    TIMEOUT.timeout,
  );
});

describe("a task move the server stopped in", () => {
  for (const [point, ends] of [
    ["started", "undone"],
    ["images", "undone"],
    ["loaded", "finished"],
    ["removed", "finished"],
  ] as const) {
    it(
      `is ${ends} at the next start when it stopped at ${point}, touching no other task`,
      async () => {
        const { s, main, personal, A, B, project, there, epic, task, other } = await twoBoards(crashing(point));
        const image = addImage(s, main, task.id);
        const own = B.services.tasks.create({ projectId: there.id, title: "Theirs" });
        const loose = A.services.tasks.create({ projectId: project.id, title: "Loose" });
        const others = [epic.id, other.id];
        expect((await move(s, main, { taskIds: [task.id, loose.id], board: personal })).status).toBe(500);
        const [onMain, onPersonal] = [image.path(main), image.path(personal)];

        const again = await s.restart(quiet);
        const [A2, B2] = [ctxOf(again, main), ctxOf(again, personal)];
        for (const id of [task.id, loose.id]) {
          expect([has(A2, id), has(B2, id)]).toEqual([ends === "undone", ends === "finished"]);
        }
        for (const id of others) expect([has(A2, id), has(B2, id)]).toEqual([true, false]);
        expect([has(A2, own.id), has(B2, own.id)]).toEqual([false, true]);
        expect([existsSync(onMain), existsSync(onPersonal)]).toEqual([ends === "undone", ends === "finished"]);
        expect(again.host.store.projectMoves.open()).toEqual([]);
        // Whichever board has them, they can be changed there, and the old one leads to them.
        const where = ends === "undone" ? A2 : B2;
        expect(where.services.tasks.update(task.id, { title: "After" }, "user").title).toBe("After");
        expect(again.host.projectMoves.whereIs(main, task.id)?.now?.boardId).toBe(
          ends === "finished" ? personal : undefined,
        );
        expect(count(B2.db, "SELECT count(*) AS n FROM tasks WHERE id IN (?, ?)", task.id, loose.id)).toBe(
          ends === "finished" ? 2 : 0,
        );
      },
      TIMEOUT.timeout,
    );
  }

  it(
    "keeps only its own tasks locked while it waits for the other board, and finishes once both open",
    async () => {
      const { s, main, personal, folder, project, task, other } = await twoBoards(crashing("loaded"));
      expect((await move(s, main, { taskIds: [task.id], board: personal })).status).toBe(500);
      const file = join(folder, "data.sqlite");
      await s.stop();
      renameSync(file, `${file}.away`);
      const waiting = await boardsServer(s.config, quiet);
      const A = ctxOf(waiting, main);
      expect(() => A.services.tasks.update(task.id, { title: "Changed" }, "user")).toThrow(/being moved to "Personal"/);
      expect(() => A.services.tasks.delete([task.id], {}, "user")).toThrow(/being moved to "Personal"/);
      expect(A.services.tasks.update(other.id, { title: "Free" }, "user").title).toBe("Free");
      expect(A.services.tasks.create({ projectId: project.id, title: "New" }).title).toBe("New");
      await waiting.stop();
      renameSync(`${file}.away`, file);

      const again = await boardsServer(s.config, quiet);
      expect([has(ctxOf(again, main), task.id), has(ctxOf(again, personal), task.id)]).toEqual([false, true]);
      expect(ctxOf(again, main).services.tasks.summary(other.id).title).toBe("Free");
      expect(again.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  for (const all of [true, false]) {
    it(
      `is finished when ${all ? "all its tasks have" : "one of its tasks has"} moved on to a third board since`,
      async () => {
        const { s, main, personal, A, B, project, task } = await twoBoards();
        const loose = A.services.tasks.create({ projectId: project.id, title: "Loose" });
        const third = (await s.add("Third")).id;
        const C = ctxOf(s, third);
        const image = addImage(s, main, task.id);
        // Personal has used the numbers they had, so they get others there.
        for (let i = 0; i < 4; i++)
          B.services.tasks.create({ projectId: B.services.projects.general().id, title: "Theirs" });
        A.db.exec(
          "CREATE TRIGGER stuck BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
        );
        const onMain = image.path(main);
        expect((await move(s, main, { taskIds: [task.id, loose.id], board: personal })).status).toBe(500);
        A.db.exec("DROP TRIGGER stuck");
        ageLinks(B.db);
        const on = all ? [task.id, loose.id] : [task.id];
        const numberThere = B.services.tasks.summary(task.id).number;
        await moved(s, personal, {
          taskIds: on,
          board: third,
          into: { [B.services.tasks.summary(task.id).projectId]: C.services.projects.general().id },
        });

        const again = await s.restart(quiet);
        const boards = [main, personal, third].map((id) => ctxOf(again, id));
        expect(boards.map((b) => has(b, task.id))).toEqual([false, false, true]);
        expect(boards.map((b) => has(b, loose.id))).toEqual([false, !all, all]);
        expect(again.host.store.projectMoves.open()).toEqual([]);
        expect(existsSync(onMain)).toBe(false);
        // The number it had here leads through the board it went to first.
        expect(again.host.projectMoves.whereIs(main, `#${task.number}`)).toMatchObject({
          pointer: { board: { id: personal }, toNumber: numberThere },
          now: { boardId: third },
        });
      },
      TIMEOUT.timeout,
    );
  }

  it(
    "waits, locked, while a board its tasks may have moved on to isn't open, and finishes once it is",
    async () => {
      const { s, main, personal, A, B, there, task } = await twoBoards();
      const third = await s.add("Third");
      const general = ctxOf(s, third.id).services.projects.general().id;
      A.db.exec("CREATE TRIGGER stuck BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
      expect((await move(s, main, { taskIds: [task.id], board: personal })).status).toBe(500);
      A.db.exec("DROP TRIGGER stuck");
      ageLinks(B.db);
      await moved(s, personal, { taskIds: [task.id], board: third.id, into: { [there.id]: general } });
      await s.stop();
      const file = join(third.folder, "data.sqlite");
      renameSync(file, `${file}.away`);

      const waiting = await boardsServer(s.config, quiet);
      expect(waiting.host.store.projectMoves.open()).toHaveLength(1);
      expect(ctxOf(waiting, main).services.projects.taskLockedForMove(task.id)).toMatch(/being moved to "Personal"/);
      await waiting.stop();
      renameSync(`${file}.away`, file);

      const again = await boardsServer(s.config, quiet);
      expect([main, personal, third.id].map((id) => has(ctxOf(again, id), task.id))).toEqual([false, false, true]);
      expect(again.host.store.projectMoves.open()).toEqual([]);
      expect(again.host.projectMoves.whereIs(main, task.id)?.now?.boardId).toBe(third.id);
    },
    TIMEOUT.timeout,
  );

  it(
    "stays locked when the board it left is archived and restored before it ends",
    async () => {
      const { s, main, personal, A, project, task, other } = await twoBoards();
      A.db.exec("CREATE TRIGGER stuck BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
      expect((await move(s, main, { taskIds: [task.id], board: personal })).status).toBe(500);
      A.db.exec("DROP TRIGGER stuck");
      await s.host.archive(main);
      await s.host.restore(main);
      const A2 = ctxOf(s, main);
      expect(A2).not.toBe(A);
      expect(() => A2.services.tasks.update(task.id, { title: "Lost?" }, "user")).toThrow(/being moved to "Personal"/);
      expect(A2.services.tasks.update(other.id, { title: "Free" }, "user").title).toBe("Free");
      expect(A2.services.tasks.create({ projectId: project.id, title: "New" }).title).toBe("New");

      const again = await s.restart(quiet);
      expect([has(ctxOf(again, main), task.id), has(ctxOf(again, personal), task.id)]).toEqual([false, true]);
    },
    TIMEOUT.timeout,
  );

  it(
    "is undone when its tasks were deleted for good on the other board, which keeps them here",
    async () => {
      const { s, main, personal, B, task } = await twoBoards(crashing("loaded"));
      expect((await move(s, main, { taskIds: [task.id], board: personal })).status).toBe(500);
      B.services.tasks.delete([task.id], {}, "user");
      B.services.tasks.purge([task.id], "user");
      const again = await s.restart(quiet);
      expect([has(ctxOf(again, main), task.id), has(ctxOf(again, personal), task.id)]).toEqual([true, false]);
      expect(ctxOf(again, main).services.projects.taskLockedForMove(task.id)).toBeNull();
      expect(again.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "is undone when the write on the other board fails, leaving both as they were",
    async () => {
      const { s, main, personal, A, B, task } = await twoBoards();
      const before = [snapshot(A.db), snapshot(B.db)];
      B.db.exec(
        "CREATE TRIGGER no_room BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
      );
      const res = await move(s, main, { taskIds: [task.id], board: personal });
      expect(res.status).toBe(500);
      B.db.exec("DROP TRIGGER no_room");
      expect([snapshot(A.db), snapshot(B.db)]).toEqual(before);
      expect(A.services.projects.taskLockedForMove(task.id)).toBeNull();
    },
    TIMEOUT.timeout,
  );
});

describe("what stands in the way of a task's move", () => {
  it(
    "is named, and nothing moves",
    async () => {
      const { s, main, personal, A, B, project, epic, task, other } = await twoBoards();
      const old = (await s.add("Old")).id;
      await s.request(`/api/boards/${old}/archive`, { method: "POST" });
      const [archived, trashed] = ["Put away", "Thrown away"].map((title) =>
        A.services.tasks.create({ projectId: project.id, title }),
      );
      A.services.tasks.update(archived!.id, { archived: true }, "user");
      A.services.tasks.delete([trashed!.id], {}, "user");
      const closed = B.services.projects.create({ title: "Closed" });
      B.services.projects.update(closed.id, { archived: true });
      const before = [snapshot(A.db), snapshot(B.db)];

      const refusals = async (body: Record<string, unknown>) =>
        (await preview(s, main, { board: personal, ...body })).refusals;
      const kinds = async (body: Record<string, unknown>) => (await refusals(body)).map((r) => r.kind);
      // One of several is enough, and it is named.
      expect(await refusals({ taskIds: [task.id, epic.id] })).toMatchObject([
        { kind: "epic", items: [`#${epic.number} Epic`] },
      ]);
      expect(await refusals({ taskIds: [task.id, archived!.id, trashed!.id] })).toMatchObject([
        {
          kind: "put-away",
          items: [`#${archived!.number} Put away: archived`, `#${trashed!.number} Thrown away: in the trash`],
        },
      ]);
      expect(await kinds({ taskIds: [task.id], board: main })).toEqual(["same-board"]);
      expect(await kinds({ taskIds: [task.id], board: old })).toEqual(["board"]);
      expect(await kinds({ taskIds: [task.id], into: { [project.id]: closed.id } })).toEqual(["into"]);
      for (const body of [
        { taskIds: [task.id, epic.id] },
        { taskIds: [task.id, archived!.id] },
        { taskIds: [task.id], board: main },
        { taskIds: [task.id], board: old },
        { taskIds: [task.id], into: { [project.id]: closed.id } },
      ]) {
        expect((await move(s, main, { board: personal, ...body })).status).toBe(409);
      }
      expect((await move(s, main, { taskIds: ["nope"], board: personal })).status).toBe(404);
      expect((await move(s, main, { taskIds: [], board: personal })).status).toBe(400);

      // Work on one of them; work on another task of its project is no matter.
      const run = (taskId: string) =>
        A.db
          .prepare(
            `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'busy', 'running', 'working', ?, ?)`,
          )
          .run(randomUUID(), SAIL_START_PLANNED, taskId, project.id, now(), now());
      const idle = () => A.db.prepare("DELETE FROM sail_runs WHERE dedupe_key = 'busy'").run();
      run(other.id);
      expect(await kinds({ taskIds: [task.id] })).toEqual([]);
      idle();
      run(task.id);
      expect(await refusals({ taskIds: [task.id, other.id] })).toMatchObject([
        { kind: "running", items: [expect.stringContaining(`#${task.number} Build it`)] },
      ]);
      expect((await move(s, main, { taskIds: [task.id, other.id], board: personal })).status).toBe(409);
      idle();

      expect([snapshot(A.db), snapshot(B.db)]).toEqual(before);
      expect(s.host.store.projectMoves.open()).toEqual([]);
    },
    TIMEOUT.timeout,
  );

  it(
    "is a machine that holds one and can't be reached, and one that can gives it back first",
    async () => {
      const { s, main, personal, A, task } = await twoBoards();
      const machine = A.services.fleet.add({
        instanceId: "engine-1",
        name: "engine",
        routes: [{ kind: "socket", deviceId: "d" }],
      });
      createRepos(A.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: now() });
      const connection = (value: "connected" | "disconnected") => {
        vi.spyOn(A.integrations.fleet, "list").mockReturnValue({
          machines: [{ ...machine, connection: value }],
        } as never);
        vi.spyOn(A.integrations.fleet, "isConnected").mockReturnValue(value === "connected");
      };
      vi.spyOn(A.integrations.fleet, "request").mockImplementation(async (_id, path) =>
        path.endsWith("/give-up")
          ? Response.json({ id: "g", stopped: [], left: [], pushed: [], branches: [], kept: [] })
          : Response.json({ kept: [] }),
      );
      connection("disconnected");
      const away = await preview(s, main, { taskIds: [task.id], board: personal });
      expect(away.refusals).toMatchObject([{ kind: "held", items: [expect.stringContaining("engine")] }]);
      expect((await move(s, main, { taskIds: [task.id], board: personal })).status).toBe(409);
      expect(A.services.holds.get(task.id)?.machineId).toBe(machine.id);

      connection("connected");
      const shown = await preview(s, main, { taskIds: [task.id], board: personal });
      expect([shown.refusals, shown.takenBack]).toEqual([[], [`#${task.number} Build it: held by engine`]]);
      await moved(s, main, { taskIds: [task.id], board: personal });
      expect(has(ctxOf(s, personal), task.id)).toBe(true);
    },
    TIMEOUT.timeout,
  );

  it(
    "is a move of the same task, or of its project, under way",
    async () => {
      const { s, main, personal, A, project, task, other } = await twoBoards();
      const twice = await Promise.all([
        move(s, main, { taskIds: [task.id], board: personal }),
        move(s, main, { taskIds: [task.id], board: personal }),
      ]);
      expect(twice.map((res) => res.status)).toEqual([200, 404]);
      expect(await twice[1].text()).toContain('moved to the board \\"Personal\\"');

      A.services.projects.lockForMove(project.id, "The project is moving");
      expect((await preview(s, main, { taskIds: [other.id], board: personal })).refusals).toMatchObject([
        { kind: "moving", message: "The project is moving" },
      ]);
      A.services.projects.lockForMove(project.id, null);
    },
    TIMEOUT.timeout,
  );

  it(
    "keeps the moving tasks read-only, and nothing else of their project",
    async () => {
      const { A, project, task, other } = await twoBoards();
      const elsewhere = A.services.projects.create({ title: "Other" });
      const trashed = A.services.tasks.create({ projectId: project.id, title: "Trashed" });
      A.services.tasks.delete([trashed.id], {}, "user");
      A.services.projects.lockTasksForMove("m1", [task.id, trashed.id], "They are moving");
      expect(() => A.services.tasks.update(task.id, { title: "No" }, "user")).toThrow("They are moving");
      expect(() => A.services.tasks.update(task.id, { projectId: elsewhere.id }, "user")).toThrow("They are moving");
      expect(() => A.services.tasks.delete([task.id], {}, "user")).toThrow("They are moving");
      expect(() => A.services.tasks.purge([trashed.id], "user")).toThrow("They are moving");
      expect(A.services.tasks.update(other.id, { title: "Yes" }, "user").title).toBe("Yes");
      expect(A.services.projects.update(project.id, { title: "Renamed" }).title).toBe("Renamed");
      A.services.projects.lockTasksForMove("m1", [task.id, trashed.id], null);
      expect(A.services.tasks.update(task.id, { title: "Free" }, "user").title).toBe("Free");
    },
    TIMEOUT.timeout,
  );
});

describe("where tasks go", () => {
  it(
    "is refused when a match or a task's project has changed since the owner confirmed",
    async () => {
      const { s, main, personal, A, B, project, there, task } = await twoBoards();
      const elsewhere = B.services.projects.create({ title: "Elsewhere" });
      const body = { taskIds: [task.id], board: personal };
      const seen = await preview(s, main, body);
      const refused = async (input: Record<string, unknown>) => {
        const res = await move(s, main, input);
        expect(res.status).toBe(409);
        expect(await res.text()).toContain("has changed since you looked");
        expect(has(A, task.id)).toBe(true);
      };
      // The repository is another project's there by now.
      B.services.projects.update(there.id, { repository: "github.com/acme/old" });
      B.services.projects.update(elsewhere.id, { repository: "github.com/acme/app" });
      await refused({ ...body, assigned: seen.assigned });

      // The owner chose a project for the one the task was in, and it is in another now, which has a match of its own.
      const chosen = { ...body, into: { [project.id]: there.id } };
      const { assigned } = await preview(s, main, chosen);
      const second = A.services.projects.create({ title: "Second", repository: "github.com/acme/second" });
      B.services.projects.create({ title: "Second there", repository: "github.com/acme/second" });
      A.services.tasks.update(task.id, { projectId: second.id }, "user");
      await refused({ ...chosen, assigned });
      expect(s.host.store.projectMoves.open()).toEqual([]);

      const looked = await preview(s, main, body);
      expect(looked.projects).toMatchObject([{ id: second.id, into: { title: "Second there" } }]);
      expect((await move(s, main, { ...body, assigned: looked.assigned })).status).toBe(200);
    },
    TIMEOUT.timeout,
  );

  it(
    "is said to have no room when the board has no project in use",
    async () => {
      const { s, main, personal, B, task } = await twoBoards();
      for (const { id } of B.services.projects.list()) B.services.projects.update(id, { archived: true });
      const shown = await preview(s, main, { taskIds: [task.id], board: personal });
      expect(shown.targets).toEqual([]);
      expect(shown.refusals).toMatchObject([
        { kind: "into", message: expect.stringContaining('"Personal" has no project in use') },
      ]);
      const res = await move(s, main, { taskIds: [task.id], board: personal });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("has no project in use");
    },
    TIMEOUT.timeout,
  );

  it(
    "is refused when a task would lose a target branch the owner wasn't shown, in the project they chose",
    async () => {
      const { s, main, personal, A, B, project, there, task } = await twoBoards();
      const setBranch = (branch: string | null) =>
        A.db.prepare("UPDATE tasks SET target_branch = ? WHERE id = ?").run(branch, task.id);
      const refused = async (body: Record<string, unknown>, assigned: string) => {
        const res = await move(s, main, { ...body, assigned });
        expect(res.status).toBe(409);
        expect(await res.text()).toContain("the target branch it loses there, has changed since you looked");
        expect([has(A, task.id), has(B, task.id)]).toEqual([true, false]);
      };

      // The chosen project is of another repository by now.
      setBranch("release/2");
      const chosen = { taskIds: [task.id], board: personal, into: { [project.id]: there.id } };
      const kept = await preview(s, main, chosen);
      expect(kept.branchesCleared).toEqual([]);
      B.services.projects.update(there.id, { repository: "github.com/acme/other" });
      await refused(chosen, kept.assigned);

      // The task was given a branch, then another one.
      const general = { ...chosen, into: { [project.id]: B.services.projects.general().id } };
      setBranch(null);
      const without = await preview(s, main, general);
      setBranch("release/2");
      await refused(general, without.assigned);
      const withOne = await preview(s, main, general);
      setBranch("release/3");
      await refused(general, withOne.assigned);
      expect(s.host.store.projectMoves.open()).toEqual([]);

      const looked = await preview(s, main, general);
      expect(looked.branchesCleared).toMatchObject([{ branch: "release/3" }]);
      expect((await move(s, main, { ...general, assigned: looked.assigned })).status).toBe(200);
    },
    TIMEOUT.timeout,
  );

  it(
    "says which tasks lose their target branch, in a project of another repository only",
    async () => {
      const { s, main, personal, A, B, project, task } = await twoBoards();
      A.db.prepare("UPDATE tasks SET target_branch = 'release/2' WHERE id = ?").run(task.id);
      const body = { taskIds: [task.id], board: personal };
      expect((await preview(s, main, body)).branchesCleared).toEqual([]);
      const general = { ...body, into: { [project.id]: B.services.projects.general().id } };
      expect((await preview(s, main, general)).branchesCleared).toEqual([
        { task: `#${task.number} Build it`, branch: "release/2" },
      ]);
      const branch = () => B.db.prepare("SELECT target_branch AS b FROM tasks WHERE id = ?").get(task.id);
      await moved(s, main, general);
      expect(branch()).toEqual({ b: null });
      expect(last(B.db, task.id, "target_changed")).toMatchObject({ from: "release/2", to: null });
    },
    TIMEOUT.timeout,
  );

  it(
    "can't be a project a stopped move keeps read-only, but can when only tasks of it are",
    async () => {
      const { s, main, personal, A, project, task } = await twoBoards();
      const third = (await s.add("Third")).id;
      const C = ctxOf(s, third);
      const theirs = C.services.projects.create({ title: "App too", repository: "github.com/acme/app" });
      const [one, two] = ["One", "Two"].map((title) => C.services.tasks.create({ projectId: theirs.id, title }));
      A.db.exec("CREATE TRIGGER stuck BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
      expect((await move(s, main, { taskIds: [task.id], board: personal })).status).toBe(500);
      await moved(s, third, { taskIds: [one!.id], board: main });
      expect(A.services.tasks.summary(one!.id).projectId).toBe(project.id);
      A.db.exec("DROP TRIGGER stuck");

      // Now the whole project is stuck.
      const again = await s.restart(quiet);
      const [A2, C2] = [ctxOf(again, main), ctxOf(again, third)];
      A2.db.exec("CREATE TRIGGER stuck BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
      const work = (await again.add("Work")).id;
      const whole = (body: Record<string, unknown>, from: string, path = "") =>
        again.request(`${pathOf(again, from)}${PROJECT_MOVES_PATH}${path}`, { method: "POST", json: body });
      expect((await whole({ projectId: project.id, to: { board: work } }, main)).status).toBe(500);
      const body = { taskIds: [two!.id], board: main };
      expect((await preview(again, third, body)).refusals).toMatchObject([{ kind: "moving", items: ["App"] }]);
      expect((await move(again, third, body)).status).toBe(409);
      const all = { projectId: theirs.id, into: project.id };
      expect(await (await whole({ ...all, board: main }, third, "/preview")).json()).toMatchObject({
        refusals: [{ kind: "moving", items: ["App"] }],
      });
      expect((await whole({ ...all, to: { board: main } }, third)).status).toBe(409);
      expect([has(A2, two!.id), has(C2, two!.id)]).toEqual([false, true]);

      // So the stopped move can still be finished.
      A2.db.exec("DROP TRIGGER stuck");
      const ended = await again.restart(quiet);
      expect(ended.host.store.projectMoves.open()).toEqual([]);
      expect(has(ctxOf(ended, work), one!.id)).toBe(true);
    },
    TIMEOUT.timeout,
  );
});

describe("the numbers of tasks that move", () => {
  for (const renumbered of [false, true]) {
    it(
      `leave a machine's number from before a migration on the board that gave it, ${renumbered ? "with a new number" : "the number kept"}`,
      async () => {
        const { s, main, personal, A, B, there, task } = await twoBoards();
        const alias = (board: string) =>
          JSON.stringify({ board, number: 7, numberPrefix: "E", at: "2026-11-01T00:00:00.000Z", sameBoard: true });
        const setAlias = (ctx: Ctx, id: string, board: string) =>
          ctx.db.prepare("UPDATE tasks SET moved_from_json = ? WHERE id = ?").run(alias(board), id);
        setAlias(A, task.id, "Main");
        // Personal has an #E7 of its own.
        const theirs = B.services.tasks.create({ projectId: there.id, title: "Theirs" });
        setAlias(B, theirs.id, "Personal");
        if (renumbered) B.services.tasks.create({ projectId: there.id, title: "Theirs too" });

        await moved(s, main, { taskIds: [task.id], board: personal });
        const came = B.services.tasks.summary(task.id);
        expect(came.number === task.number).toBe(!renumbered);
        const from = came.movedFrom;
        expect(from ? [from.board, from.number, from.numberPrefix] : []).toEqual(
          renumbered ? ["Main", task.number, ""] : [],
        );
        expect(B.services.tasks.resolveId("#E7")).toBe(theirs.id);
        expect(s.host.projectMoves.whereIs(main, "#E7")?.now).toMatchObject({ boardId: personal, taskId: task.id });

        // Home again, with it.
        ageLinks(B.db);
        const back = await preview(s, personal, { taskIds: [task.id], board: main });
        expect(back.renumbered.map((r) => r.back)).toEqual(renumbered ? [true] : []);
        await moved(s, personal, { taskIds: [task.id], board: main });
        expect(A.services.tasks.resolveId("#E7")).toBe(task.id);
        expect(A.services.tasks.summary(task.id)).toMatchObject({
          number: task.number,
          movedFrom: { numberPrefix: "E", number: 7, sameBoard: true },
        });
        expect(B.services.tasks.resolveId("#E7")).toBe(theirs.id);
      },
      TIMEOUT.timeout,
    );
  }

  it(
    "come back with a task that moves back, and old ones lead agents and links to it meanwhile",
    async () => {
      const { s, main, personal, A, B, there, task } = await twoBoards();
      // Personal has used Main's numbers already.
      const theirs = [1, 2, 3].map((i) => B.services.tasks.create({ projectId: there.id, title: `Theirs ${i}` }));
      const shown = await preview(s, main, { taskIds: [task.id], board: personal });
      expect(shown.renumbered).toMatchObject([{ taskId: task.id, from: `#${task.number}`, back: false }]);
      const result = await moved(s, main, { taskIds: [task.id], board: personal });
      const { to } = result.tasks[0]!;
      expect(to).toBe(shown.renumbered[0]!.to);
      expect(B.services.tasks.summary(task.id).movedFrom).toMatchObject({
        board: "Main",
        number: task.number,
        alone: true,
      });

      const res = await s.request(`/api/tasks/${task.number}`);
      expect(res.status).toBe(404);
      const { error } = (await res.json()) as { error: { message: string; details: { movedAway: MovedAwayNow } } };
      expect(error.message).toBe(`#${task.number} moved to the board "Personal", where it is ${to}.`);
      expect(error.details.movedAway.now?.boardId).toBe(personal);
      const link = await s.request(`/?task=${task.number}`);
      expect(link.headers.get("location")).toContain(`/?task=${task.id}`);

      // The old number is Personal's own task too, so an agent is asked; its uuid always finds it.
      const clash = await tool(s, "get_task", { task: `#${task.number}` });
      expect(clash).toMatch(/^! CONFLICT/);
      expect(clash).toContain(`#${task.number} moved to the board "Personal"`);
      expect(clash).toContain(theirs[task.number - 1]!.id);
      const found = await tool(s, "get_task", { task: task.id });
      expect(found).toContain("Build it");
      expect(found).not.toContain("with its project");

      const home = await preview(s, personal, { taskIds: [task.id], board: main });
      expect(home.renumbered).toMatchObject([{ from: to, to: `#${task.number}`, back: true }]);
      await moved(s, personal, { taskIds: [task.id], board: main });
      expect(A.services.tasks.summary(task.id)).toMatchObject({ number: task.number, movedFrom: null });
      expect(A.services.tasks.resolveId(`#${task.number}`)).toBe(task.id);
      expect(last(A.db, task.id, "project_moved")).toMatchObject({ fromNumber: expect.any(Number), back: true });
      expect(count(A.db, "SELECT count(*) AS n FROM moved_tasks WHERE task_id = ?", task.id)).toBe(0);
      expect(s.host.projectMoves.whereIs(personal, to)?.now).toMatchObject({ boardId: main, number: task.number });
      // And there once more, to the number it had there.
      ageLinks(A.db);
      const again = await moved(s, main, { taskIds: [task.id], board: personal });
      expect(again.tasks[0]!.to).toBe(to);
      expect(s.host.projectMoves.whereIs(main, task.id)?.now?.boardId).toBe(personal);
      expect(s.host.projectMoves.whereIs(personal, task.id)).toBeNull();
    },
    TIMEOUT.timeout,
  );
});
