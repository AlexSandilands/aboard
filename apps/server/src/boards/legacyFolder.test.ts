import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVICE_SWITCHES_FILE } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.ts";
import { openServerStore } from "./store.ts";
import { addBoardTask, addUnsentChange, projectOnlyBoard, releasedRunner } from "../test/releasedRunner.ts";
import { DISK_TEST_TIMEOUT } from "../test/timeouts.ts";
import {
  FAILED,
  folderKind,
  hostedRunnerWork,
  markRunnerFolder,
  runnerEvidence,
  runnersInside,
} from "./legacyFolder.ts";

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

describe("what a folder holds", { timeout: DISK_TEST_TIMEOUT }, () => {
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
    // Paired with a board, and no tasks or projects.
    const paired = temp();
    database(paired, { migrateTo: BEFORE_CORTEX, tokens: 1 });
    expect(folderKind(paired)).toBe("runner");
    const store = temp();
    database(store, { tasks: 2 });
    expect(folderKind(store)).toBe("runner");
    const service = temp();
    writeFileSync(join(service, SERVICE_SWITCHES_FILE), "{}");
    expect(folderKind(service)).toBe("runner");
    const joined = temp();
    writeFileSync(join(joined, "connection.json"), "{}");
    expect(folderKind(joined)).toBe("runner");
    // The mark beside this version's store, tasks and all.
    markRunnerFolder(store);
    expect(folderKind(store)).toBe("runner");
  });

  it("is unclear when a runner's things are beside a board's, so nothing opens or takes it", () => {
    // An old board with tasks, or projects only, where a service was switched on or a runner connected or marked.
    for (const [file, contents] of [
      [SERVICE_SWITCHES_FILE, "{}"],
      ["connection.json", "{}"],
      ["runner-role.json", "{}"],
    ] as const) {
      const withTasks = temp();
      database(withTasks, { migrateTo: BEFORE_CORTEX, tasks: 2 });
      writeFileSync(join(withTasks, file), contents);
      expect(folderKind(withTasks)).toBe("unclear");
      const projectsOnly = temp();
      projectOnlyBoard(projectsOnly);
      writeFileSync(join(projectsOnly, file), contents);
      expect(folderKind(projectsOnly)).toBe("unclear");
    }
    // A list of boards, old or this version's, with a runner's file beside it.
    const several = temp();
    database(several, { migrateTo: BEFORE_CORTEX, tasks: 1 });
    openServerStore(join(several, "server.sqlite")).close();
    writeFileSync(join(several, SERVICE_SWITCHES_FILE), "{}");
    expect(folderKind(several)).toBe("unclear");
    const cortex = temp();
    database(cortex, { tasks: 1 });
    openServerStore(join(cortex, "server.sqlite")).close();
    writeFileSync(join(cortex, "connection.json"), "{}");
    expect(folderKind(cortex)).toBe("unclear");
    // A board's token with projects of its own and no task.
    const tokenAndProjects = temp();
    database(tokenAndProjects, { migrateTo: BEFORE_CORTEX, projects: 1, tokens: 1 });
    expect(folderKind(tokenAndProjects)).toBe("unclear");
  });

  it("is a released runner's by what a runner kept", () => {
    // Paired, holding a task: each of its tasks has its working copy, and its project is mapped to the board's.
    const paired = join(temp(), "runner");
    releasedRunner(paired, { paired: true });
    expect(folderKind(paired)).toBe("runner");
    // Unpaired once it had a project's folder: the project and its mapping stay, with no task or token.
    const unpaired = join(temp(), "runner");
    releasedRunner(unpaired, { paired: false, unpaired: true });
    expect(folderKind(unpaired)).toBe("runner");
    // Beside a board server's with projects and no task yet, which stays a board.
    const board = join(temp(), "board");
    projectOnlyBoard(board);
    expect(folderKind(board)).toBe("old-board");
    // A task of each: nothing takes it for either.
    const mixed = join(temp(), "runner");
    releasedRunner(mixed, { paired: true });
    addBoardTask(mixed);
    expect(folderKind(mixed)).toBe("unclear");
    // Read from copies: nothing is written beside the database looked at.
    expect(readdirSync(board).sort()).toEqual(["data.sqlite"]);
  });

  it("tells the General project alone, which both made first, by where it is or the owner naming it", () => {
    const home = temp();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const runnerHome = join(home, `.${BRAND.id}-runner`);
      releasedRunner(runnerHome, { paired: false });
      expect(folderKind(runnerHome)).toBe("runner");
      const boardHome = join(home, `.${BRAND.id}`);
      releasedRunner(boardHome, { paired: false });
      expect(folderKind(boardHome)).toBe("old-board");
      const elsewhere = join(temp(), "data");
      releasedRunner(elsewhere, { paired: false });
      expect(folderKind(elsewhere)).toBe("unclear");
      expect(folderKind(elsewhere, true)).toBe("runner");
      expect(runnerEvidence(elsewhere)).toBe("unclear");
      // Whatever its name, a runner's mark settles it.
      markRunnerFolder(elsewhere);
      expect(folderKind(elsewhere)).toBe("runner");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("finds every runner's folder inside a folder, at any depth, but the old board's own and links", () => {
    const old = temp();
    database(old, { migrateTo: BEFORE_CORTEX, tasks: 1 });
    // The released board's own runner, of its version, and its boards: part of the old folder.
    releasedRunner(join(old, "runner"), { paired: true });
    mkdirSync(join(old, "boards", "b1"), { recursive: true });
    database(join(old, "boards", "b1"), { migrateTo: BEFORE_CORTEX, tasks: 1 });
    expect(runnersInside(old)).toEqual({ runners: [], unread: null });
    // A link to a runner's folder elsewhere: removing the old folder removes the link, not what it points at.
    const outside = temp();
    markRunnerFolder(outside);
    symlinkSync(outside, join(old, "linked"), "junction");
    expect(runnersInside(old).runners).toEqual([]);
    // A runner of this version marked three folders down, a released paired runner with no mark, and a store of this
    // version where the old board kept its own.
    const deep = join(old, "machines", "me", "work");
    mkdirSync(deep, { recursive: true });
    markRunnerFolder(deep);
    releasedRunner(join(old, "other"), { paired: true });
    rmSync(join(old, "runner"), { recursive: true });
    mkdirSync(join(old, "runner"));
    database(join(old, "runner"));
    expect(runnersInside(old).runners.sort()).toEqual([deep, join(old, "other"), join(old, "runner")].sort());
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says when a folder inside couldn't be looked through",
    () => {
      const old = temp();
      const shut = join(old, "shut");
      mkdirSync(shut);
      chmodSync(shut, 0o000);
      try {
        expect(runnersInside(old)).toEqual({ runners: [], unread: shut });
      } finally {
        chmodSync(shut, 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says when a database inside couldn't be read, in a folder that could, or its write-ahead log",
    () => {
      const old = temp();
      database(old, { migrateTo: BEFORE_CORTEX, tasks: 1 });
      const hosted = join(old, "runner");
      releasedRunner(hosted, { paired: true });
      addUnsentChange(hosted);
      const db = join(hosted, "data.sqlite");
      chmodSync(db, 0o000);
      try {
        expect(runnersInside(old)).toEqual({ runners: [], unread: db });
        expect(hostedRunnerWork(old)).toBe(FAILED);
      } finally {
        chmodSync(db, 0o600);
      }
      expect(hostedRunnerWork(old)).toEqual({ unsent: 1, held: 1 });
      writeFileSync(`${db}-wal`, "");
      chmodSync(`${db}-wal`, 0o000);
      try {
        expect(runnersInside(old)).toEqual({ runners: [], unread: db });
        expect(hostedRunnerWork(old)).toBe(FAILED);
      } finally {
        chmodSync(`${db}-wal`, 0o600);
      }
    },
  );

  it("takes a store in boards for a board's only when the old folder's list names it, and a runner's never", () => {
    const old = temp();
    database(old, { migrateTo: BEFORE_CORTEX, tasks: 1 });
    const list = new DatabaseSync(join(old, "server.sqlite"));
    list.exec("CREATE TABLE boards (id TEXT PRIMARY KEY); INSERT INTO boards VALUES ('first'), ('b1')");
    list.close();
    // A listed board with the token a runner paired with: the board's.
    mkdirSync(join(old, "boards", "b1"), { recursive: true });
    database(join(old, "boards", "b1"), { migrateTo: BEFORE_CORTEX, tasks: 1, tokens: 1 });
    expect(runnersInside(old)).toEqual({ runners: [], unread: null });
    // Beside it, a released paired runner the list doesn't name, and one kept in a listed board's folder.
    releasedRunner(join(old, "boards", "other"), { paired: true });
    expect(runnersInside(old).runners).toEqual([join(old, "boards", "other")]);
    rmSync(join(old, "boards", "b1"), { recursive: true });
    releasedRunner(join(old, "boards", "b1"), { paired: false, unpaired: true });
    expect(runnersInside(old).runners.sort()).toEqual([join(old, "boards", "b1"), join(old, "boards", "other")].sort());
  });

  it.skipIf(process.platform === "win32")(
    "warns of nothing for an old board's runner that is a link, which removing the folder leaves",
    () => {
      const old = temp();
      database(old, { migrateTo: BEFORE_CORTEX, tasks: 1 });
      const elsewhere = temp();
      releasedRunner(elsewhere, { paired: true });
      addUnsentChange(elsewhere);
      symlinkSync(elsewhere, join(old, "runner"));
      expect(hostedRunnerWork(old)).toBeNull();
      expect(runnersInside(old)).toEqual({ runners: [], unread: null });
      rmSync(join(old, "runner"));
      mkdirSync(join(old, "runner"));
      symlinkSync(join(elsewhere, "data.sqlite"), join(old, "runner", "data.sqlite"));
      expect(hostedRunnerWork(old)).toBeNull();
    },
  );

  it("tells what the old board's own runner hasn't sent, read from a copy", () => {
    const old = temp();
    database(old, { migrateTo: BEFORE_CORTEX, tasks: 1 });
    expect(hostedRunnerWork(old)).toBeNull();
    const hosted = join(old, "runner");
    releasedRunner(hosted, { paired: false });
    expect(hostedRunnerWork(old)).toBeNull();
    rmSync(hosted, { recursive: true });
    releasedRunner(hosted, { paired: true });
    addUnsentChange(hosted);
    const files = readdirSync(hosted).sort();
    expect(hostedRunnerWork(old)).toEqual({ unsent: 1, held: 1 });
    expect(readdirSync(hosted).sort()).toEqual(files);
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
