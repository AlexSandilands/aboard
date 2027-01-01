import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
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
import type { Db } from "../db/database.ts";
import { openDatabase } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { readDumpDir, writeDumpDir } from "../services/backup/files.ts";
import { loadDump } from "../services/backup/restore.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { MOVED_TABLES } from "./collect.ts";
import { SimulatedCrash, type MovePoint } from "./index.ts";
import { pointerOf } from "./pointers.ts";
import { TABLE_RULES } from "./tables.ts";
import {
  addImage,
  ageLinks,
  cortexHere,
  count,
  crashing,
  ctxOf,
  now,
  numbers,
  pathOf,
  quiet,
  seed,
  snapshot,
  TIMEOUT,
  tool,
  type Ctx,
} from "../test/projectMoves.ts";

afterEach(stopServers);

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

/** A server with Main and Personal, which most moves are between. */
async function twoBoards(overrides: Parameters<typeof cortexHere>[0] = quiet) {
  const s = await cortexHere(overrides);
  const main = s.host.defaultId();
  const personal = (await s.add("Personal")).id;
  return { s, main, personal, A: ctxOf(s, main), B: ctxOf(s, personal) };
}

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
      A.services.tasks.update(other.id, { targetBranch: "release/2.1", mockupFirst: true }, "user");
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
        mockupFirst: true,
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
    "gives a task whose number is taken, or was, the board's next, and its old one back when it moves back",
    async () => {
      const { s, main, personal, A, B } = await twoBoards();
      // Main has #1 to #3 in its project. Personal had them too: #3 is gone for good, but a note may still name it.
      const { project } = seed(A);
      const general = B.services.projects.general().id;
      const [, , gone] = ["Mine 1", "Mine 2", "Gone"].map((title) =>
        B.services.tasks.create({ projectId: general, title }),
      );
      B.services.tasks.delete([gone!.id], {}, "user");
      B.services.tasks.purge([gone!.id], "user");

      const shown = await preview(s, main, { projectId: project.id, board: personal });
      expect(shown.renumbered.map((r) => `${r.from}->${r.to}`)).toEqual(["#1->#4", "#2->#5", "#3->#6"]);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(numbers(B.db, project.id).toSorted()).toEqual(["4", "5", "6"]);
      const renumbered = B.services.tasks.summaries({ projectId: project.id }).find((t) => t.number === 4)!;
      expect(renumbered.movedFrom).toMatchObject({ board: "Main", number: 1 });
      // A new task there takes a number none of them has.
      expect(B.services.tasks.create({ projectId: general, title: "Mine 3" }).number).toBe(7);
      // Main keeps the numbers for the pointers: a new task there doesn't reuse them.
      const fresh = A.services.tasks.create({ projectId: A.services.projects.general().id, title: "New" });
      expect(fresh.number).toBe(4);

      await moved(s, personal, { projectId: project.id, to: { board: main } });
      expect(numbers(A.db, project.id)).toEqual(["1", "2", "3"]);
      expect(A.services.tasks.summaries({ projectId: project.id }).map((t) => t.movedFrom)).toEqual([null, null, null]);
      expect(count(A.db, "SELECT count(*) AS n FROM moved_tasks")).toBe(0);
      expect(count(B.db, "SELECT count(*) AS n FROM moved_tasks")).toBe(3);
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
    "keeps an approval with the project, and asks again for tasks the owner puts into the project there",
    async () => {
      const { s, main, personal, A, B } = await twoBoards();
      const approval = JSON.stringify({
        at: now(),
        by: "owner",
        content: "x",
        place: "y",
        drifted: false,
        begun: false,
      });
      const repository = "github.com/acme/app";
      const [itself, combined] = [{ title: "Notes" }, { title: "App", repository }].map((input) => {
        const project = A.services.projects.create(input);
        const task = A.services.tasks.create({ projectId: project.id, title: "Approved" });
        A.db.prepare("UPDATE tasks SET approval_json = ? WHERE id = ?").run(approval, task.id);
        return { project, task };
      });
      const approvalThere = ({ task }: { task: { id: string } }) =>
        B.db.prepare("SELECT approval_json AS approval FROM tasks WHERE id = ?").get(task.id);
      await moved(s, main, { projectId: itself!.project.id, to: { board: personal } });
      expect(approvalThere(itself!)).toEqual({ approval });

      const { project, task } = combined!;
      const there = B.services.projects.create({ title: "App there", repository });
      const shown = await preview(s, main, { projectId: project.id, board: personal });
      expect(shown.existing).toEqual({ id: there.id, title: "App there", why: "repository", required: true });
      expect(shown.refusals.map((r) => r.kind)).toEqual(["into"]);
      expect((await move(s, main, { projectId: project.id, to: { board: personal } })).status).toBe(409);

      const result = await moved(s, main, { projectId: project.id, to: { board: personal }, into: there.id });
      expect(result.projectId).toBe(there.id);
      expect(B.services.tasks.detail(task.id).projectId).toBe(there.id);
      expect(approvalThere(combined!)).toEqual({ approval: null });
      const apps = B.services.projects.list().filter((p) => p.title.startsWith("App"));
      expect(apps.map((p) => p.id)).toEqual([there.id]);
    },
    TIMEOUT.timeout,
  );

  it(
    "finds the other boards' project of the remote a folder gained, for its tasks to go into",
    async () => {
      const { s, main, personal, A, B } = await twoBoards();
      const engine = A.services.fleet.add({
        instanceId: randomUUID(),
        name: "engine",
        routes: [{ kind: "socket", deviceId: "engine" }],
      }).id;
      const folder = { onMachine: { machineId: engine, folder: "/srv/site" } };
      const origin = "git@github.com:acme/site.git";
      const site = A.services.projects.create(folder);
      const task = A.services.tasks.create({ projectId: site.id, title: "Publish" });
      const call = { workspacePath: "/srv/site", machineId: engine, origin };
      A.services.projects.resolve({ ...call, repository: origin });
      const there = B.services.projects.create({ title: "Site there", repository: "github.com/acme/site" });
      const elsewhere = (address: string) =>
        s.json<unknown[]>(`${REPOSITORY_ELSEWHERE_PATH}?address=${encodeURIComponent(address)}`);
      // The board asked from is left out: it has its own projects.
      expect(await elsewhere(origin)).toEqual([
        { board: { id: personal, name: "Personal" }, project: { id: there.id, title: "Site there" } },
      ]);
      expect(await elsewhere("github.com/acme/other")).toEqual([]);
      expect(await elsewhere("not an address")).toEqual([]);
      const shown = await preview(s, main, { projectId: site.id, board: personal });
      expect(shown.existing).toEqual({ id: there.id, title: "Site there", why: "repository", required: true });
      await moved(s, main, { projectId: site.id, to: { board: personal }, into: there.id });
      expect(B.services.tasks.summary(task.id).projectId).toBe(there.id);

      // An archived board still answers a read where the folder names a remote it hasn't kept.
      const kept = A.services.projects.create({ onMachine: { machineId: engine, folder: "/srv/docs" } });
      await s.host.archive(main);
      const archived = s.host.readable().find((b) => b.id === main)!.ctx;
      const docs = { workspacePath: "/srv/docs", machineId: engine, origin: "github.com/acme/docs" };
      expect(archived.services.projects.resolve(docs).id).toBe(kept.id);
      expect(archived.services.projects.get(kept.id).onMachine?.remote).toBeNull();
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
  it(
    "keeps the project where it is until its board told the machine, through its own store there, and takes nothing else",
    async () => {
      // A task Main took from engine whose give-up didn't get there: the loss is Main's to tell, through Main's store on
      // the machine, which has the work, the sessions and the revocations. Laptop holds another task of the project.
      let engineIs: "away" | "failing" | "there" = "away";
      const { s, main, personal, A, B } = await twoBoards();
      const { project, task } = seed(A);
      const other = A.services.tasks.create({ projectId: project.id, title: "On the laptop" });
      const add = (name: string) =>
        A.services.fleet.add({ instanceId: `${name}-1`, name, routes: [{ kind: "socket", deviceId: name }] });
      const [machine, laptop] = [add("engine"), add("laptop")];
      createRepos(A.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: now() });
      A.services.holds.unplace(task.id, "user", { forced: true });
      createRepos(A.db).holds.insert({ taskId: other.id, machineId: laptop.id, heldAt: now() });
      const lost = (ctx: Ctx) => ctx.services.holds.loss(task.id, machine.id) !== null;
      expect(lost(A)).toBe(true);
      const sent: { board: string; machine: string; path: string }[] = [];
      for (const [board, { integrations }] of [
        [main, A],
        [personal, B],
      ] as const) {
        vi.spyOn(integrations.fleet, "list").mockImplementation(
          () =>
            ({
              machines: [
                { ...machine, connection: engineIs === "away" ? "disconnected" : "connected" },
                { ...laptop, connection: "connected" },
              ],
            }) as never,
        );
        vi.spyOn(integrations.fleet, "isConnected").mockImplementation(
          (id) => id !== machine.id || engineIs !== "away",
        );
        vi.spyOn(integrations.fleet, "request").mockImplementation(async (id, path) => {
          sent.push({ board, machine: id === machine.id ? "engine" : "laptop", path });
          if (id === machine.id && engineIs === "failing") throw new Error("engine didn't answer");
          return path.endsWith("/give-up")
            ? Response.json({ id: "g", stopped: [], left: [], pushed: [], branches: [], kept: [] })
            : Response.json({ kept: [] });
        });
      }

      const said = JSON.stringify(await preview(s, main, { projectId: project.id, board: personal }));
      expect(said).toContain("engine");
      expect(said).toContain("Settings → Cortex");
      for (const state of ["away", "failing"] as const) {
        engineIs = state;
        const res = await move(s, main, { projectId: project.id, to: { board: personal } });
        expect([state, res.status]).toEqual([state, 409]);
        expect(JSON.stringify(await res.json())).toContain("engine");
        expect(A.services.projects.get(project.id).title).toBe("App");
        expect([state, lost(A), lost(B)]).toEqual([state, true, false]);
        // Nothing taken from the laptop for a move that couldn't happen.
        expect(A.services.holds.get(other.id)?.machineId).toBe(laptop.id);
        expect(sent.filter((r) => r.machine === "laptop" && r.path.startsWith("/fleet/tasks/"))).toEqual([]);
      }

      engineIs = "there";
      sent.length = 0;
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      expect(sent.filter((r) => r.machine === "engine" && r.path.endsWith("/give-up"))).toEqual([
        { board: main, machine: "engine", path: `/fleet/tasks/${task.id}/give-up` },
      ]);
      // Nothing left for the new board to send through its own store, which never had the work.
      expect([lost(A), lost(B)]).toEqual([false, false]);
    },
    TIMEOUT.timeout,
  );
});

describe("a moved task's fence counts", () => {
  const counts = (ctx: Ctx, taskId: string) => [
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
  it(
    "go along and come back as the newest, and hold until they run out on both clocks, whatever is said there",
    async () => {
      const start = Date.parse("2026-01-05T10:00:00.000Z");
      let wall = start;
      let steady = 0;
      const { s, main, personal, A, B } = await twoBoards({ ...quiet, now: () => new Date(wall), mono: () => steady });
      const { project, task } = seed(A);
      const engine = A.services.fleet.add({
        instanceId: "engine-1",
        name: "engine",
        routes: [{ kind: "socket", deviceId: "d-1" }],
      });
      const grants = (ctx: Ctx) =>
        ctx.db.prepare("SELECT machine_id, granted_at FROM start_grants WHERE task_id = ?").all(task.id);
      const grant = ({ services: { holds } }: Ctx) => holds.grantStart(task.id, engine.id, holds.fence(task.id));
      /** Whether engine may still start under a grant, which a start elsewhere waits for. */
      const holds = (ctx: Ctx) => ctx.services.holds.movingTo(task.id, "laptop-id") !== null;
      // engine asked this of Main's store there; stopped since, it may still start under it until it runs out.
      expect(grant(A)).toEqual({ granted: true });
      const first = { machine_id: engine.id, granted_at: new Date(start).toISOString() };
      A.services.holds.stopped(task.id);
      await moved(s, main, { projectId: project.id, to: { board: personal } });
      // The board it left answers for it no more.
      expect([grants(A), grants(B)]).toEqual([[], [first]]);
      // What engine's store for Personal keeps says nothing of the job in Main's.
      const saysItIsOver = ({ services }: Ctx) => {
        services.holds.acknowledged(task.id, engine.id, services.holds.fence(task.id) + 1);
        services.holds.cleanedUp(task.id, engine.id, services.holds.grantedAt(task.id, engine.id));
      };
      saysItIsOver(B);
      expect(holds(B)).toBe(true);
      // The wall clock jumps three minutes; seconds have passed.
      wall += 3 * 60_000;
      steady += 5_000;
      expect(holds(B)).toBe(true);

      // Granted again where it went; and an older row of it here, as one a stopped move or a backup left.
      expect(grant(B)).toEqual({ granted: true });
      B.services.holds.stopped(task.id);
      A.db
        .prepare(
          "INSERT INTO start_grants (task_id, machine_id, machine_name, fence, granted_at) VALUES (?, ?, 'engine', 1, ?)",
        )
        .run(task.id, engine.id, new Date(start + 60_000).toISOString());
      await moved(s, personal, { projectId: project.id, to: { board: main } });
      expect(grants(A)).toEqual([{ machine_id: engine.id, granted_at: new Date(wall).toISOString() }]);
      saysItIsOver(A);
      wall += START_GRANT_MS + START_GRANT_SLACK_MS;
      steady += START_GRANT_MS + START_GRANT_SLACK_MS - 1;
      expect(holds(A)).toBe(true);
      steady += 1;
      expect(holds(A)).toBe(false);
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
  it(
    "is set up for the new board and forgotten for the old one on each, and a folder project's own goes along",
    async () => {
      const { s, main, personal, A, B } = await twoBoards();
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

      const { project } = seed(A);
      const machines = [
        { id: "m-1", name: "laptop" },
        { id: "m-2", name: "desk" },
      ];
      for (const ctx of [A, B]) vi.spyOn(ctx.integrations.fleet, "list").mockReturnValue({ machines } as never);
      const done: string[] = [];
      vi.spyOn(B.integrations.fleet, "checkouts").mockReturnValue([]);
      // As the old board's reconciler does: once a machine was asked to forget it, no report lists it any more.
      vi.spyOn(A.integrations.fleet, "checkouts").mockImplementation(() =>
        done.some((step) => step.startsWith("forget"))
          ? []
          : [{ projectId: project.id, title: "App", path: "~/code/app", state: "ready" }],
      );
      vi.spyOn(B.integrations.machineProjects, "set").mockImplementation(async (machine, id, path) => {
        done.push(`set ${machine} ${id} ${path}`);
        return { ok: true } as never;
      });
      vi.spyOn(A.integrations.machineProjects, "forget").mockImplementation(async (machine, id) => {
        done.push(`forget ${machine} ${id}`);
        return null;
      });
      const result = await moved(s, main, { projectId: project.id, to: { board: personal } });
      for (const { id } of machines) {
        expect(done.filter((step) => step.includes(` ${id} `))).toEqual([
          `set ${id} ${project.id} ~/code/app`,
          `forget ${id} ${project.id}`,
        ]);
      }
      expect(result.folders).toEqual(machines.map(({ name }) => ({ machine: name, done: true, note: null })));
    },
    TIMEOUT.timeout,
  );
});

describe("a moved project and the backup", () => {
  it(
    "never restores a task that is on another board, however far it went or unreadable that is, and does once it is on none",
    async () => {
      const s = await cortexHere(quiet);
      const main = s.host.defaultId();
      const [b, c] = [await s.add("B"), await s.add("C")];
      const A = ctxOf(s, main);
      const { project, task } = seed(A);
      const before = A.services.backup.dump();
      const bBefore = ctxOf(s, b.id).services.backup.dump();
      // Each board has used more numbers than the one before it.
      for (const [board, used] of [
        [b, 5],
        [c, 20],
      ] as const) {
        const { services } = ctxOf(s, board.id);
        const general = services.projects.general().id;
        for (let i = 0; i < used; i++) services.tasks.create({ projectId: general, title: "Mine" });
      }
      const cBefore = ctxOf(s, c.id).services.backup.dump();
      /** What a backup from before the moves says of the task on `server`'s Main, where it isn't any more. */
      const restoring = (server: BoardsServer) => {
        const { services, db } = ctxOf(server, main);
        let refused = "";
        try {
          services.backup.restoreTask(before, task.number, { actor: "user" });
        } catch (error) {
          refused = (error as Error).message;
        }
        expect(count(db, "SELECT count(*) AS n FROM tasks WHERE id = ?", task.id)).toBe(0);
        const shown = services.backup.diff(before).tasks.find((t) => t.taskId === task.id);
        return { refused, movedAway: shown?.movedAway };
      };
      await moved(s, main, { projectId: project.id, to: { board: b.id } });

      // The pointers and the board's record of the move are in its dump, and survive the folder form and a restore.
      const after = A.services.backup.dump();
      expect(after.moved_tasks.map((row) => row.task_id)).toContain(task.id);
      expect(after.project_moves).toMatchObject([{ side: "out", project_id: project.id }]);
      const dir = mkdtempSync(join(tmpdir(), "moves-backup-"));
      writeDumpDir(dir, after);
      const read = readDumpDir(dir);
      rmSync(dir, { recursive: true });
      expect(read.moved_tasks).toEqual(after.moved_tasks);
      expect(read.project_moves).toEqual(after.project_moves);
      const loaded = openDatabase(":memory:");
      loadDump(loaded, read);
      expect(pointerOf(loaded, task.id)?.board.id).toBe(b.id);
      loaded.close();
      // The board it went to records its side too.
      expect(ctxOf(s, b.id).services.backup.dump().project_moves).toMatchObject([{ side: "in" }]);
      const onB = ctxOf(s, b.id).services.tasks.summary(task.id).number;
      expect(restoring(s)).toMatchObject({
        refused: expect.stringContaining(`moved with its project to the board "B", as #${onB}`),
        movedAway: { board: { id: b.id, name: "B" }, toNumber: onB },
      });

      // It went on, and is named as it is now: also once B is as before either move, and no longer says where to.
      await moved(s, b.id, { projectId: project.id, to: { board: c.id } });
      const onC = ctxOf(s, c.id).services.tasks.summary(task.id).number;
      expect(onC).not.toBe(onB);
      const atC = {
        refused: expect.stringContaining(`to the board "C", as #${onC}`),
        movedAway: { board: { id: c.id, name: "C" }, toNumber: onC, toNumberPrefix: "" },
      };
      expect(restoring(s)).toMatchObject(atC);
      ctxOf(s, b.id).services.backup.restoreBoard(bBefore, { attachmentsFrom: null });
      expect(s.host.projectMoves.whereIs(main, task.id)?.now?.boardId).toBe(c.id);
      expect(restoring(s)).toMatchObject(atC);

      // While C can't be opened it may be there.
      await s.stop();
      const file = join(c.folder, "data.sqlite");
      renameSync(file, `${file}.away`);
      const broken = await boardsServer(s.config, quiet);
      expect(broken.host.list().find((board) => board.id === c.id)?.state).toBe("failed");
      expect(broken.host.projectMoves.whereIs(main, task.id)).toMatchObject({ now: null, unreadable: true });
      expect(restoring(broken).refused).toMatch(/moved with its project/);
      await broken.stop();
      renameSync(`${file}.away`, file);

      // C goes back to before it came too: it is on no board, and Main's pointer names where it isn't.
      const again = await boardsServer(s.config, quiet);
      ctxOf(again, c.id).services.backup.restoreBoard(cBefore, { attachmentsFrom: null });
      expect(again.host.projectMoves.whereIs(main, task.id)?.now).toBeNull();
      const here = ctxOf(again, main);
      expect(here.services.backup.diff(before).tasks.find((t) => t.taskId === task.id)?.movedAway).toBeNull();
      // Its project, on no board either, comes back with it, and open tabs are told of it.
      const heard: string[] = [];
      here.bus.subscribe((event) => heard.push(event.type === "project.upserted" ? event.project.id : event.type));
      // A backup whose project had a folder of a computer: Cortex keeps neither it nor its key.
      for (const row of before.projects.filter((p) => p.id === project.id)) {
        Object.assign(row, { workspace_root: "/home/someone/app", workspace_key: "/home/someone/app" });
      }
      here.services.backup.restoreTask(before, task.number, { actor: "user" });
      expect(heard).toContain(project.id);
      const folder = here.db.prepare("SELECT workspace_root, workspace_key FROM projects WHERE id = ?").get(project.id);
      expect(folder).toEqual({ workspace_root: null, workspace_key: null });
      expect(here.services.tasks.resolveId(task.id)).toBe(task.id);
      expect(here.services.projects.get(project.id).title).toBe(project.title);
      expect(count(here.db, "SELECT count(*) AS n FROM moved_tasks WHERE task_id = ?", task.id)).toBe(0);
    },
    TIMEOUT.timeout,
  );
});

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
    "follows a page or a number of either board they left, and asks which task a number of both means",
    async () => {
      const { s, main, personal, A, B } = await twoBoards();
      const { project, epic } = seed(A);
      // A number a machine gave, whose prefix holds a digit: #E27 may be E2's 7.
      const machines = A.services.tasks.create({ title: "Old machine task", projectId: project.id });
      A.db.prepare("UPDATE tasks SET number_prefix = 'E2', number = 7 WHERE id = ?").run(machines.id);
      expect(A.services.tasks.resolveId("#E27")).toBe(machines.id);
      const theirs = B.services.projects.create({ title: "Garden" });
      const weed = B.services.tasks.create({ projectId: theirs.id, title: "Weed it" });
      expect([epic.number, weed.number]).toEqual([1, 1]);
      // To a board made for the move.
      await moved(s, main, { projectId: project.id, to: { newBoard: { name: "Work", color: 120 } } });
      const work = (await s.list()).find((board) => board.name === "Work")!;
      expect(work).toMatchObject({ color: 120, state: "open", taskCount: 4 });
      await moved(s, personal, { projectId: theirs.id, to: { board: work.id } });
      // Work's #1 is the epic, which kept its number; the Garden task was #1 on Personal and has a new one.
      expect(ctxOf(s, work.id).services.tasks.summary(weed.id).number).not.toBe(1);
      expect(s.host.projectMoves.whereIs(main, "#E27")?.now?.taskId).toBe(machines.id);

      for (const place of [{}, { projectId: theirs.id }, { projectId: project.id }]) {
        const answer = await tool(s, "get_task", { task: "#1", ...place });
        expect(answer).toMatch(/^! CONFLICT: #1 names two tasks/);
        expect(answer).toContain(epic.id);
        expect(answer).toContain(weed.id);
      }

      // A page of the board it left, by that one's name or its id, leads to it.
      for (const at of ["personal", "Personal", personal]) {
        const old = await s.request(`/b/${at}/?task=1`);
        const there = old.headers.get("location")!;
        expect([at, old.status, there]).toEqual([at, 302, `/b/${work.id}/?task=${weed.id}`]);
        expect((await s.request(there)).headers.get("location")).toBe(`/b/work/?task=${weed.id}`);
      }
      // A number it never had stays on the board.
      expect((await s.request("/b/personal/?task=999")).headers.get("location")).toBeNull();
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
    "is a move of it under way, which happens once and keeps the project, and only that, read-only",
    async () => {
      let whileLocked = () => {};
      const { s, main, personal, A, B } = await twoBoards({
        ...quiet,
        projectMoveCrash: (at: MovePoint) => {
          if (at === "images") whileLocked();
        },
      });
      const { project, task, other } = seed(A);
      const trashed = A.services.tasks.create({ projectId: project.id, title: "Trashed" });
      const { tasks, projects } = A.services;
      tasks.delete([trashed.id], {}, "user");
      const elsewhere = projects.create({ title: "Elsewhere" });
      const edits: Record<string, () => unknown> = {
        "a new task": () => tasks.create({ projectId: project.id, title: "New" }),
        "a new title": () => projects.update(project.id, { title: "Renamed" }),
        "a task to the trash": () => tasks.delete([other.id], {}, "user"),
        "a task out of it for good": () => tasks.purge([trashed.id], "user"),
        "a task into another project": () => tasks.update(task.id, { projectId: elsewhere.id }, "user"),
      };
      const refused: Record<string, string> = {};
      whileLocked = () => {
        for (const [what, edit] of Object.entries(edits)) {
          try {
            edit();
            refused[what] = "";
          } catch (error) {
            refused[what] = (error as Error).message;
          }
        }
        // Another project's tasks are its own business.
        tasks.create({ projectId: elsewhere.id, title: "Meanwhile" });
      };
      const body = { projectId: project.id, to: { board: personal } };
      const [first, second] = await Promise.all([move(s, main, body), move(s, main, body)]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(409);
      expect(await second.text()).toContain('moved to the board \\"Personal\\"');
      const moving = expect.stringMatching(/being moved/);
      expect(refused).toEqual(Object.fromEntries(Object.keys(edits).map((what) => [what, moving])));
      expect(numbers(B.db, project.id)).toEqual(["1", "2", "3", "4"]);
      expect(tasks.summaries({ projectId: elsewhere.id }).map((t) => t.title)).toEqual(["Meanwhile"]);
      // It can be changed where it is now.
      expect(B.services.tasks.create({ projectId: project.id, title: "After" }).title).toBe("After");
    },
    TIMEOUT.timeout,
  );
});

describe("a move the server stopped in", () => {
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

  for (const titles of [[], ["One", "Two"]]) {
    it(
      `finishes a stopped move whose project, with ${titles.length} tasks, has moved on to a third board since`,
      async () => {
        const s = await cortexHere(quiet);
        const main = s.host.defaultId();
        const [personal, third] = [(await s.add("Personal")).id, (await s.add("Third")).id];
        const A = ctxOf(s, main);
        const project = A.services.projects.create({ title: "App" });
        for (const title of titles) A.services.tasks.create({ projectId: project.id, title });
        A.db.exec("CREATE TRIGGER stuck BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
        expect((await move(s, main, { projectId: project.id, to: { board: personal } })).status).toBe(500);
        A.db.exec("DROP TRIGGER stuck");
        await moved(s, personal, { projectId: project.id, to: { board: third } });

        const again = await s.restart(quiet);
        const on = (sql: string) => [main, personal, third].map((id) => count(ctxOf(again, id).db, sql, project.id));
        expect(on("SELECT count(*) AS n FROM projects WHERE id = ?")).toEqual([0, 0, 1]);
        expect(on("SELECT count(*) AS n FROM tasks WHERE project_id = ?")).toEqual([0, 0, titles.length]);
        expect(again.host.store.projectMoves.open()).toEqual([]);
      },
      TIMEOUT.timeout,
    );
  }

  it(
    "keeps the old board's copy locked until it ends, archived and restored or while the other board can't be opened",
    async () => {
      const s = await cortexHere(crashing("loaded"));
      const main = s.host.defaultId();
      const personal = await s.add("Personal");
      const { project, task } = seed(ctxOf(s, main));
      expect((await move(s, main, { projectId: project.id, to: { board: personal.id } })).status).toBe(500);
      const expectLocked = (server: BoardsServer) => {
        const { tasks } = ctxOf(server, main).services;
        expect(() => tasks.update(task.id, { title: "Lost?" }, "user")).toThrow(/being moved to "Personal"/);
        expect(() => tasks.create({ projectId: project.id, title: "Lost?" })).toThrow(/being moved/);
        expect(() => tasks.delete([task.id], {}, "user")).toThrow(/being moved/);
      };
      await s.host.archive(main);
      await s.host.restore(main);
      expectLocked(s);

      await s.stop();
      // The other board can't be opened at the next start, so the move waits; the board it left runs meanwhile.
      const file = join(personal.folder, "data.sqlite");
      renameSync(file, `${file}.away`);
      const waiting = await boardsServer(s.config, quiet);
      expectLocked(waiting);
      await waiting.stop();
      renameSync(`${file}.away`, file);

      const again = await waiting.restart(quiet);
      const tasksOn = (id: string) =>
        count(ctxOf(again, id).db, "SELECT count(*) AS n FROM tasks WHERE project_id = ?", project.id);
      expect([tasksOn(main), tasksOn(personal.id)]).toEqual([0, 3]);
      expect(ctxOf(again, personal.id).services.tasks.summary(task.id).title).toBe("Build it");
      expect(() => ctxOf(again, main).services.projects.get(project.id)).toThrow("not found");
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
    "undoes a move whose write on the other board fails, leaving every board as it was and none that was made for it",
    async () => {
      const { s, main, personal, A, B } = await twoBoards();
      const { project } = seed(A);
      const before = [snapshot(A.db), snapshot(B.db)];
      // As a full disk would: the other board's database refuses the write, a new one's too.
      const fill = (ctx: Ctx) =>
        ctx.db.exec(
          "CREATE TRIGGER no_room BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
        );
      const create = s.host.create.bind(s.host);
      const made = vi.spyOn(s.host, "create").mockImplementation(async (...args) => {
        const board = await create(...args);
        fill(ctxOf(s, board.id));
        return board;
      });
      fill(B);
      for (const to of [{ board: personal }, { newBoard: { name: "Work", color: 3 } }]) {
        const res = await move(s, main, { projectId: project.id, to });
        expect([to, res.status]).toEqual([to, 500]);
        expect(await res.text()).toContain("disk is full");
      }
      expect(made).toHaveBeenCalledOnce();
      B.db.exec("DROP TRIGGER no_room");
      expect([snapshot(A.db), snapshot(B.db)]).toEqual(before);
      expect(s.host.all().map((board) => board.name)).toEqual(["Main", "Personal"]);
      expect(s.host.store.projectMoves.open()).toEqual([]);
      expect(A.services.projects.lockedForMove(project.id)).toBeNull();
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
