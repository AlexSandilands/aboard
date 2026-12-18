import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, SERVICE_SWITCHES_FILE } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { openServerStore } from "./store.ts";
import { addBoardTask, projectOnlyBoard, releasedRunner } from "../test/releasedRunner.ts";
import { folderKind, markRunnerFolder } from "./legacyFolder.ts";

// Which data a folder holds, as the service, a runner and the backup CLI choose theirs by it: a runner never opens an old
// board as its store, and keeps the folder it has.

const BEFORE_CORTEX = "069_sail_fleet_logbook_values";
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-kind-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A board's database in `dir`, with what it is given. */
function database(
  dir: string,
  { migrateTo, tasks = 0, projects = 0, tokens = 0 } = {} as Partial<{
    migrateTo: string;
    tasks: number;
    projects: number;
    tokens: number;
  }>,
): void {
  const db = openDatabase(join(dir, "data.sqlite"), migrateTo ? { migrateTo } : {});
  const at = "2026-11-01T00:00:00.000Z";
  for (let i = 0; i < Math.max(projects, tasks > 0 ? 1 : 0); i++) {
    db.prepare("INSERT INTO projects (id, title, position, created_at, updated_at) VALUES (?, 'App', ?, ?, ?)").run(
      `p${i}`,
      `a${i}`,
      at,
      at,
    );
  }
  for (let i = 0; i < tasks; i++) {
    db.prepare(
      `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
       VALUES (?, ?, 'p0', 'Work', 'backlog', ?, 'user', ?, ?, ?)`,
    ).run(`t${i}`, i + 1, `a${i}`, at, at, at);
  }
  for (let i = 0; i < tokens; i++) {
    const columns = (db.prepare("PRAGMA table_info(fleet_tokens)").all() as Array<{ name: string; notnull: number }>)
      .filter((c) => c.notnull)
      .map((c) => c.name);
    db.prepare(`INSERT INTO fleet_tokens (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
      ...columns.map((c) => `${c}-${i}`),
    );
  }
  db.close();
}

describe("what a folder holds", () => {
  it("is empty when there is nothing, or no folder", () => {
    expect(folderKind(join(temp(), "none"))).toBe("empty");
    expect(folderKind(temp())).toBe("empty");
  });

  it("is an old board for any board of a version before Cortex, tasks or not, a hosted runner too", () => {
    const withTasks = temp();
    database(withTasks, { migrateTo: BEFORE_CORTEX, tasks: 1 });
    expect(folderKind(withTasks)).toBe("old-board");
    // Projects and settings, and no task yet.
    const projectsOnly = temp();
    database(projectsOnly, { migrateTo: BEFORE_CORTEX, projects: 1 });
    expect(folderKind(projectsOnly)).toBe("old-board");
    // A board server that machines paired with as a hosted runner: its tasks make it a board.
    const hosting = temp();
    database(hosting, { migrateTo: BEFORE_CORTEX, tasks: 1, tokens: 1 });
    expect(folderKind(hosting)).toBe("old-board");
    // Several boards: the list is there.
    const several = temp();
    database(several, { migrateTo: BEFORE_CORTEX, tasks: 1 });
    openServerStore(join(several, "server.sqlite")).close();
    expect(folderKind(several)).toBe("old-board");
  });

  it("is a runner's when a runner keeps its things there, of a version before Cortex or this one", () => {
    // Paired with a board, and no tasks of its own.
    const paired = temp();
    database(paired, { migrateTo: BEFORE_CORTEX, tokens: 1 });
    expect(folderKind(paired)).toBe("runner");
    // A runner of a version before Cortex that hasn't paired yet holds nothing a board would.
    const unpaired = temp();
    database(unpaired, { migrateTo: BEFORE_CORTEX });
    expect(folderKind(unpaired)).toBe("runner");
    const store = temp();
    database(store);
    expect(folderKind(store)).toBe("runner");
    const service = temp();
    writeFileSync(join(service, SERVICE_SWITCHES_FILE), "{}");
    expect(folderKind(service)).toBe("runner");
    const joined = temp();
    writeFileSync(join(joined, "connection.json"), "{}");
    expect(folderKind(joined)).toBe("runner");
  });

  it("is a released runner's by what a runner kept, and the mark any runner writes now", () => {
    // Only the General project every server made, and its setting.
    const unpaired = join(temp(), "runner");
    releasedRunner(unpaired, { paired: false });
    expect(folderKind(unpaired)).toBe("runner");
    // Paired, holding a task: each of its tasks has its working copy.
    const paired = join(temp(), "runner");
    releasedRunner(paired, { paired: true });
    expect(folderKind(paired)).toBe("runner");
    // Beside a board server's with projects and no task yet, which stays a board.
    const board = join(temp(), "board");
    projectOnlyBoard(board);
    expect(folderKind(board)).toBe("old-board");
    // A task of each: nothing takes it for either.
    const mixed = join(temp(), "runner");
    releasedRunner(mixed, { paired: true });
    addBoardTask(mixed);
    expect(folderKind(mixed)).toBe("unclear");
    // A runner of this version marks its folder: a board's tasks don't make it a board.
    const marked = temp();
    database(marked, { migrateTo: BEFORE_CORTEX, tasks: 2 });
    expect(folderKind(marked)).toBe("old-board");
    markRunnerFolder(marked);
    expect(folderKind(marked)).toBe("runner");
    // Read from copies: nothing is written beside the database looked at.
    expect(readdirSync(board).sort()).toEqual(["data.sqlite"]);
  });

  it("is Cortex's when its list of boards goes with boards of this version", () => {
    const cortex = temp();
    database(cortex, { tasks: 1 });
    openServerStore(join(cortex, "server.sqlite")).close();
    expect(folderKind(cortex)).toBe("cortex");
    // Its first board deleted: the others say.
    const others = temp();
    openServerStore(join(others, "server.sqlite")).close();
    mkdirSync(join(others, "boards", "b1"), { recursive: true });
    database(join(others, "boards", "b1"), { tasks: 1 });
    expect(folderKind(others)).toBe("cortex");
    const oldOthers = temp();
    openServerStore(join(oldOthers, "server.sqlite")).close();
    mkdirSync(join(oldOthers, "boards", "b1"), { recursive: true });
    database(join(oldOthers, "boards", "b1"), { migrateTo: BEFORE_CORTEX, tasks: 1 });
    expect(folderKind(oldOthers)).toBe("old-board");
  });
});
