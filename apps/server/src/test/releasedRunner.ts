import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, type Db } from "../db/database.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";

/** The last migration of the released versions, before Cortex. */
export const RELEASED = "069_sail_fleet_logbook_values";

const AT = "2026-11-01T00:00:00.000Z";

function addTask(db: Db, id: string, number: number, projectId: string, title: string): void {
  db.prepare(
    `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
     VALUES (?, ?, ?, ?, 'in_progress', ?, 'user', ?, ?, ?)`,
  ).run(id, number, projectId, title, `a${number}`, AT, AT, AT);
}

/**
 * A runner's data dir as a released version left it, with no file of this version's: its database, which made the
 * General project as every server did, and its instance id. `paired`: joined to a board, from which it holds a task
 * (its working copy, with a change the board hasn't had yet) and the token it pairs with. `unpaired`: it was joined and
 * had a project's folder set, then unpaired: the project and its mapping stay, with no task or token.
 */
export function releasedRunner(
  dir: string,
  { paired, unpaired = false }: { paired: boolean; unpaired?: boolean },
): { heldTitle: string | null } {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "instance-id"), "a1b2c3d4-0000-4000-8000-000000000001\n");
  const db = openDatabase(join(dir, "data.sqlite"), { migrateTo: RELEASED });
  db.prepare(
    "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('general', 'General', 'a', ?, ?)",
  ).run(AT, AT);
  db.prepare("INSERT INTO settings (key, value_json) VALUES (?, ?)").run(
    GENERAL_PROJECT_KEY,
    JSON.stringify("general"),
  );
  let heldTitle: string | null = null;
  if (paired || unpaired) {
    db.prepare(
      "INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('app', 'App', 'b', ?, ?)",
    ).run(AT, AT);
    db.prepare(
      "INSERT INTO copied_projects (project_id, board_id, remote, remote_url, checkout) VALUES ('app', 'board-app', 'github.com/acme/app', NULL, '/work/app')",
    ).run();
  }
  if (paired) {
    heldTitle = "Held here, changed since";
    addTask(db, "held", 7, "app", heldTitle);
    db.prepare("INSERT INTO working_copies (task_id, role, created_at) VALUES ('held', 'held', ?)").run(AT);
    const columns = (db.prepare("PRAGMA table_info(fleet_tokens)").all() as Array<{ name: string; notnull: number }>)
      .filter((c) => c.notnull)
      .map((c) => c.name);
    db.prepare(`INSERT INTO fleet_tokens (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
      ...columns.map((c) => `${c}-board`),
    );
  }
  db.close();
  return { heldTitle };
}

/** Adds to a released runner's database a change to its held task that the board hasn't had yet. */
export function addUnsentChange(dir: string): void {
  const db = openDatabase(join(dir, "data.sqlite"), { migrateTo: RELEASED });
  db.prepare("INSERT INTO change_log (version, kind, task_id, at, payload_json) VALUES (1, 'note', 'held', ?, ?)").run(
    AT,
    JSON.stringify({ text: "Only here" }),
  );
  db.close();
}

/** A released board server's data dir whose one board has projects and no task yet. */
export function projectOnlyBoard(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(join(dir, "data.sqlite"), { migrateTo: RELEASED });
  db.prepare("INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'App', 'a', ?, ?)").run(
    AT,
    AT,
  );
  db.close();
}

/** Adds to a released database a task that isn't a runner's (no working copy), as a board server's are. */
export function addBoardTask(dir: string): void {
  const db = openDatabase(join(dir, "data.sqlite"), { migrateTo: RELEASED });
  addTask(db, "boards", 8, "app", "A board's own");
  db.close();
}
