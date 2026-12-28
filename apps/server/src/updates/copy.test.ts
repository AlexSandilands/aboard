import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DISK_TEST_TIMEOUT } from "../test/timeouts.ts";
import { COPY_FOLDER, copyBytes, databasesOf, dropCopy, makeCopy, restoreCopy, shortOfRoom } from "./copy.ts";

let dir: string;
let cortex: string;
let runner: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-copy-`));
  cortex = join(dir, "cortex");
  runner = join(dir, "runner");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A database holding one value, which a test changes as a new version would. */
function database(path: string, value: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS t (v TEXT); DELETE FROM t");
  db.prepare("INSERT INTO t VALUES (?)").run(value);
  db.close();
}
const valueIn = (path: string): string => {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT v FROM t").get() as { v: string }).v;
  } finally {
    db.close();
  }
};

/** A Cortex with the first board, another and an archived one, and its runner with a store for the other. */
function server() {
  mkdirSync(cortex, { recursive: true });
  const list = new DatabaseSync(join(cortex, "server.sqlite"));
  list.exec(`CREATE TABLE boards (id TEXT, name TEXT, is_first INTEGER, archived_at TEXT, created_at TEXT);
    CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('old');
    INSERT INTO boards VALUES ('one', 'One', 1, NULL, '1'), ('two', 'Two', 0, NULL, '2'), ('old', 'Old', 0, 'x', '3')`);
  list.close();
  const paths = [
    join(cortex, "data.sqlite"),
    join(cortex, "boards", "two", "data.sqlite"),
    join(cortex, "boards", "old", "data.sqlite"),
    join(runner, "data.sqlite"),
    join(runner, "boards", "two", "data.sqlite"),
  ];
  for (const path of paths) database(path, "old");
  return [join(cortex, "server.sqlite"), ...paths];
}
const homes = () => ({ cortex, runner });
const both = () => [cortex, runner];

describe("the copy an update makes", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("holds every database of Cortex and its runner, archived boards' too, and puts them all back", async () => {
    const paths = server();
    const databases = databasesOf(homes());
    expect(databases.map((d) => join(d.home, d.path)).toSorted()).toEqual(paths.toSorted());
    await makeCopy(both(), databases);
    for (const path of paths) {
      const db = new DatabaseSync(path);
      db.exec("UPDATE t SET v = 'new'");
      db.close();
    }
    expect(restoreCopy(both())).toEqual([]);
    expect(paths.map(valueIn)).toEqual(paths.map(() => "old"));
    dropCopy(both());
    expect(existsSync(join(cortex, COPY_FOLDER))).toBe(false);
  });

  it("takes in changes that are still in the write-ahead log, and leaves the new version's behind", async () => {
    server();
    const path = join(cortex, "data.sqlite");
    // Two connections that stay open, as after a process that was killed: closing the last one would fold the log in.
    const before = new DatabaseSync(path);
    before.exec("PRAGMA wal_autocheckpoint = 0; UPDATE t SET v = 'last'");
    await makeCopy(both(), databasesOf(homes()));
    before.close();
    const after = new DatabaseSync(path);
    after.exec("PRAGMA wal_autocheckpoint = 0; UPDATE t SET v = 'new'");
    const wal = readFileSync(`${path}-wal`);
    after.close();
    writeFileSync(`${path}-wal`, wal);
    restoreCopy(both());
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(valueIn(path)).toBe("last");
  });

  it("goes on where putting it back was cut short", async () => {
    const paths = server();
    await makeCopy(both(), databasesOf(homes()));
    for (const path of paths.slice(1)) database(path, "new");
    // Half of them back, as a power cut would leave it.
    for (const path of ["data.sqlite", join("boards", "two", "data.sqlite")]) {
      renameSync(join(cortex, COPY_FOLDER, path), join(cortex, path));
    }
    expect(restoreCopy(both())).toEqual([]);
    expect(restoreCopy(both())).toEqual([]);
    expect(paths.map(valueIn)).toEqual(paths.map(() => "old"));
  });

  it("puts nothing back when one folder's copy isn't whole", async () => {
    server();
    await makeCopy(both(), databasesOf(homes()));
    database(join(cortex, "data.sqlite"), "new");
    rmSync(join(runner, COPY_FOLDER), { recursive: true });
    expect(restoreCopy(both())).toEqual([runner]);
    expect(valueIn(join(cortex, "data.sqlite"))).toBe("new");
  });

  it("puts nothing back when a database is gone from the copy, whose lists are both there", async () => {
    const paths = server();
    await makeCopy(both(), databasesOf(homes()));
    for (const path of paths.slice(1)) database(path, "new");
    rmSync(join(cortex, COPY_FOLDER, "boards", "two", "data.sqlite"));
    expect(restoreCopy(both())).toEqual([cortex]);
    expect(paths.slice(1).map(valueIn)).toEqual(paths.slice(1).map(() => "new"));
    // Nor when the rest is back already: the two would be of different versions.
    renameSync(join(cortex, COPY_FOLDER, "data.sqlite"), join(cortex, "data.sqlite"));
    expect(restoreCopy(both())).toEqual([cortex]);
  });

  it("puts nothing back when the write-ahead log is gone from the copy of a board that didn't open", async () => {
    server();
    const broken = join(cortex, "boards", "two", "data.sqlite");
    writeFileSync(broken, "not a database");
    await makeCopy(both(), databasesOf(homes()), new Set([broken]));
    // SQLite throws a log without a change in it away as it opens the database, so this one is put in the copy by hand.
    const copy = join(cortex, COPY_FOLDER, "boards", "two", "data.sqlite");
    writeFileSync(`${copy}-wal`, "its log");
    const listPath = join(cortex, COPY_FOLDER, "copy.json");
    const list = JSON.parse(readFileSync(listPath, "utf8")) as { databases: Array<Record<string, unknown>> };
    const walFile = statSync(`${copy}-wal`, { bigint: true }).ino.toString();
    Object.assign(
      list.databases.find((db) => db.path === join("boards", "two", "data.sqlite"))!,
      { wal: true, walFile },
    );
    writeFileSync(listPath, JSON.stringify(list));

    const log = join(dir, "log");
    renameSync(`${copy}-wal`, log);
    writeFileSync(broken, "changed");
    writeFileSync(`${broken}-wal`, "the new version's");
    expect(restoreCopy(both())).toEqual([cortex]);
    expect(readFileSync(broken, "utf8")).toBe("changed");
    // Cut short with the log back and the database not yet.
    renameSync(log, `${broken}-wal`);
    expect(restoreCopy(both())).toEqual([]);
    expect([broken, `${broken}-wal`].map((path) => readFileSync(path, "utf8"))).toEqual(["not a database", "its log"]);
  });

  it("copies a board that didn't open before as it is, and refuses any other that is damaged", async () => {
    server();
    const broken = join(cortex, "boards", "two", "data.sqlite");
    writeFileSync(broken, "not a database");
    await expect(makeCopy(both(), databasesOf(homes()))).rejects.toThrow(broken);
    await makeCopy(both(), databasesOf(homes()), new Set([broken]));
    writeFileSync(broken, "changed");
    restoreCopy(both());
    expect(readFileSync(broken, "utf8")).toBe("not a database");
  });

  it.skipIf(process.platform === "win32")("keeps the copy as private as the databases", async () => {
    server();
    await makeCopy(both(), databasesOf(homes()));
    expect(statSync(join(cortex, COPY_FOLDER)).mode & 0o077).toBe(0);
  });

  it("asks for twice the data less what the last copy takes, and for all of the release", async () => {
    server();
    const databases = databasesOf(homes());
    const data = databases.reduce((sum, d) => sum + statSync(join(d.home, d.path)).size, 0);
    expect(shortOfRoom(databases, [], () => data * 2)).toEqual([]);
    expect(shortOfRoom(databases, [], () => data)).toMatchObject([{ needed: data * 2, free: data }]);
    expect(shortOfRoom(databases, [{ folder: dir, bytes: 5 }], () => data * 2)).toMatchObject([
      { needed: data * 2 + 5 },
    ]);
    await makeCopy(both(), databases);
    const kept = copyBytes(cortex) + copyBytes(runner);
    expect(kept).toBeGreaterThan(0);
    expect(shortOfRoom(databases, [], () => data * 2 - kept)).toEqual([]);
    expect(shortOfRoom(databases, [], () => data * 2 - kept - 1)).toMatchObject([{ needed: data * 2 - kept }]);
    // The release is there before the last copy goes, so a copy larger than what the data needs makes no room for it.
    writeFileSync(join(cortex, COPY_FOLDER, "more"), Buffer.alloc(data * 3));
    expect(shortOfRoom(databases, [{ folder: dir, bytes: 500 }], () => 499)).toMatchObject([
      { needed: 500, free: 499 },
    ]);
    expect(shortOfRoom(databases, [{ folder: dir, bytes: 500 }], () => 500)).toEqual([]);
  });
});
