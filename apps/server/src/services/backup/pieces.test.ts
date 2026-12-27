import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BRAND, TASK_BUNDLE_TABLES, type BackupRow } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { seedLarge } from "../../dev/largeSeed.ts";
import { LOCAL_OWNER } from "../../http/caller.ts";
import { createTestHarness } from "../../test/harness.ts";
import { DISK_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { asRequester, requesterOf } from "../requester.ts";
import { dumpBoard, dumpBoardInPieces } from "./dump.ts";
import { writeDumpDir, writeDumpDirInPieces } from "./files.ts";

// A backup is read and written in pieces, with the server at work in between (docs/features/backup.md): what is in it must
// be the board at one moment, in the same bytes as ever, or every board's whole backup is a change on GitHub.

const ended: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const end of ended.splice(0).reverse()) end();
});

/** A board in a file, with enough in it for many pieces, whose every piece lets the rest of the server go first. */
function board() {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-pieces-`));
  ended.push(() => rmSync(dir, { recursive: true, force: true }));
  const h = createTestHarness();
  asRequester(requesterOf(LOCAL_OWNER), () =>
    seedLarge(h.services, h.db, { tasks: 30, logbookEntries: 3_000, runs: 10 }),
  );
  const path = join(dir, "board.sqlite");
  h.db.prepare("VACUUM INTO ?").run(path);
  const db = openDatabase(path);
  ended.push(() => db.close());
  let at = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (at += 1_000));
  return { db, dir };
}

/** Changes the board at each of the server's turns until `work` is done, and says how many there were. */
async function changingUntil<T>(db: Db, work: Promise<T>): Promise<{ result: T; turns: number }> {
  const done = new AbortController();
  let turns = 0;
  const changing = (async () => {
    for (; !done.signal.aborted; await nextTurn()) {
      turns += 1;
      db.prepare("UPDATE tasks SET title = ?").run(`Changed ${turns}`);
      db.prepare("DELETE FROM logbook_entries WHERE id = (SELECT max(id) FROM logbook_entries)").run();
      db.prepare("INSERT INTO label_colors (label, hue) VALUES (?, 1)").run(`new-${turns}`);
    }
  })();
  const result = await work.finally(() => done.abort());
  await changing;
  return { result, turns };
}

/** Every file under `dir`, by its path with "/". */
const tree = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path.slice(dir.length + 1).replaceAll("\\", "/"), readFileSync(path, "utf8")]),
  );

describe("a backup made in pieces", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("is the board as it was at the start, whatever changes while it is read", async () => {
    const { db } = board();
    const before = dumpBoard(db);
    const { result, turns } = await changingUntil(db, dumpBoardInPieces(db));
    expect(turns).toBeGreaterThan(5);
    expect(JSON.stringify(result)).toBe(JSON.stringify(before));
    expect(dumpBoard(db).tasks[0]!.task.title).toMatch(/^Changed/);
  });

  it("reads what every board shares at the same moment", async () => {
    const { db, dir } = board();
    const server = openDatabase(join(dir, "server.sqlite"));
    ended.push(() => server.close());
    const skill = server.prepare(
      "INSERT INTO skills (name, body, source, updated_at) VALUES (?, 'Text', 'user', '2026-12-01')",
    );
    skill.run("before");
    const before = dumpBoard(db, server);
    const reading = dumpBoardInPieces(db, server);
    skill.run("after");
    expect(JSON.stringify(await reading)).toBe(JSON.stringify(before));
    expect(before.skills.map((row) => row.name)).toEqual(["before"]);
  });

  it("fails for a board that was closed, and leaves its file free", async () => {
    const { db } = board();
    db.close();
    await expect(dumpBoardInPieces(db)).rejects.toThrow("not open");
    db.open();
  });

  it("writes the same files as one written at once, while the board changes", async () => {
    const { db, dir } = board();
    const dump = dumpBoard(db);
    const [atOnce, inPieces] = [join(dir, "at-once"), join(dir, "in-pieces")];
    const wrote = writeDumpDir(atOnce, dump);
    const { result, turns } = await changingUntil(db, writeDumpDirInPieces(inPieces, dump));
    expect(turns).toBeGreaterThan(30);
    expect(result).toEqual(wrote);
    const files = tree(inPieces);
    expect(files).toEqual(tree(atOnce));

    // Spelled out, as a change of one byte here would be a change in every file of every backup there is.
    const rows = (of: readonly BackupRow[], indent = "") =>
      of.length === 0 ? "[]" : `[\n${of.map((r) => `${indent}  ${JSON.stringify(r)}`).join(",\n")}\n${indent}]`;
    const { task, ...rest } = dump.tasks.find((bundle) => bundle.task_links.length > 0)!;
    expect(files[`tasks/${String(task.created_at).slice(0, 7)}/task-${String(task.number)}.json`]).toBe(
      `{\n  "task": ${JSON.stringify(task)},\n` +
        TASK_BUNDLE_TABLES.map((table) => `  "${table}": ${rows(rest[table], "  ")}`).join(",\n") +
        "\n}\n",
    );
    const months = Object.keys(files).filter((path) => path.startsWith("events/"));
    expect(months.length).toBeGreaterThan(1);
    for (const path of months) {
      const month = path.slice("events/".length, -".json".length);
      const events = dump.logbook_entries.filter((event) => String(event.at).startsWith(month));
      expect(files[path]).toBe(`${rows(events)}\n`);
    }
  });
});
