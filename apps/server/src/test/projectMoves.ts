import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SAIL_START_PLANNED } from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { Db } from "../db/database.ts";
import { SimulatedCrash, type MovePoint } from "../projectMoves/index.ts";
import { dumpBoard } from "../services/backup/dump.ts";
import { boardsServer, type BoardsServer } from "./boards.ts";
import { onFreePort } from "./moves.ts";
import { ownFetch } from "./ownFetch.ts";

// What the tests of moves between two boards of a server share: a project's (projectMoves.test.ts) and single tasks'
// (taskMoves.test.ts).

export const TIMEOUT = { timeout: 60_000 };
export const quiet = { log: { warn: () => {}, info: () => {} } };

export type Ctx = AppContext & { db: Db };

/**
 * A Cortex on this computer (ADR 0041), on a free port: with `local` sign-in a request from here is the owner's, so the
 * test's requests need no credential.
 */
export async function cortexHere(overrides: Parameters<typeof boardsServer>[1] = {}): Promise<BoardsServer> {
  return onFreePort((port) => boardsServer({ port, signIn: LOCAL_SIGN_IN, localRunner: null }, overrides));
}
const LOCAL_SIGN_IN = {
  provider: { kind: "local" },
  ownerEmail: "",
  origin: null,
  cookieSecret: "a cookie secret that only tests use",
} as const;

export const ctxOf = (s: BoardsServer, id: string): Ctx => s.host.moving.contextOf(id)!;
export const pathOf = (s: BoardsServer, id: string) => (id === s.host.defaultId() ? "" : `/b/${id}`);
export const now = () => new Date().toISOString();

export const count = (db: Db, sql: string, ...params: Array<string | number>) =>
  (db.prepare(sql).get(...params) as { n: number }).n;
export const numbers = (db: Db, projectId: string) =>
  (
    db
      .prepare("SELECT number_prefix || number AS n FROM tasks WHERE project_id = ? ORDER BY number")
      .all(projectId) as Array<{ n: string }>
  ).map((r) => r.n);

/** A project with what a project has: an epic and its tasks, a plan, labels, a review, an image, a run, usage. */
export function seed(ctx: Ctx, title = "App") {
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
export const ageLinks = (db: Db) => db.prepare("UPDATE task_links SET created_at = '2026-01-01T00:00:00.000Z'").run();

/** An image on the task, as a paste leaves it: its row, and its file in the board's folder. */
export function addImage(s: BoardsServer, boardId: string, taskId: string, { file = true } = {}) {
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
export const snapshot = (db: Db) => {
  const dump = dumpBoard(db);
  return JSON.stringify({
    ...dump,
    manifest: { ...dump.manifest, appVersion: "" },
  });
};

/** A tool's answer over the server's `/mcp`; a refusal starts with "! ". */
export async function tool(s: BoardsServer, name: string, args: Record<string, unknown>): Promise<string> {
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

/** The server's seams for a move that stops at `point`, as if its process died there. */
export const crashing = (point: MovePoint) => ({
  ...quiet,
  projectMoveCrash: (at: MovePoint) => {
    if (at === point) throw new SimulatedCrash(at);
  },
});
