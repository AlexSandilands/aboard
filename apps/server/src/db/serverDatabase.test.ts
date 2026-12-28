import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BEFORE_CAN_MANAGE, BEFORE_MACHINE_COLORS, BEFORE_NO_LAST_PLACES } from "../test/oldServerDatabase.ts";
import { openServerDatabase } from "./serverDatabase.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const machineColumns = (path: string): string[] => {
  const db = openServerDatabase(path);
  try {
    return (db.prepare("PRAGMA table_info(machines)").all() as { name: string }[]).map((c) => c.name);
  } finally {
    db.close();
  }
};

/** Takes a database back to when each board had its own switch and limits on a machine. */
const BEFORE_ONE_SWITCH = `
  ALTER TABLE machines DROP COLUMN takes_work;
  CREATE TABLE machine_boards (
    machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
    board_id TEXT NOT NULL,
    off_at TEXT,
    sail_limits_json TEXT,
    PRIMARY KEY (machine_id, board_id)
  ) STRICT;
`;

describe("the server database", () => {
  it("drops the boards a machine once reported from a database that has them", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    dirs.push(dir);
    const path = join(dir, "server.sqlite");
    // As the version before the drop wrote it: the columns there, and that migration and the ones after it not yet run.
    const db = openServerDatabase(path);
    db.exec("ALTER TABLE machines ADD COLUMN boards_json TEXT; ALTER TABLE machines ADD COLUMN boards_at TEXT;");
    db.exec("DROP TABLE trust_lowerings; ALTER TABLE devices DROP COLUMN replaces;");
    db.exec(BEFORE_CAN_MANAGE);
    db.exec(BEFORE_ONE_SWITCH);
    db.exec("DROP TABLE sail_custom; DROP TABLE sail_settings; DROP TABLE skills;");
    db.exec("PRAGMA user_version = 11");
    db.close();

    const columns = machineColumns(path);
    expect(columns).not.toContain("boards_json");
    expect(columns).not.toContain("boards_at");
    expect(columns).toContain("share_sessions");
  });

  /** Which machines take new work once `boards` and what each had switched off have been through the update. */
  const afterOneSwitch = (boards: { id: string; archived?: boolean }[], off: Record<string, string[]>) => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    dirs.push(dir);
    const path = join(dir, "server.sqlite");
    const db = openServerDatabase(path);
    db.exec(BEFORE_CAN_MANAGE);
    db.exec(BEFORE_ONE_SWITCH);
    const at = "2026-12-01T00:00:00.000Z";
    for (const { id, archived } of boards) {
      db.prepare("INSERT INTO boards (id, name, color, created_at, archived_at) VALUES (?, ?, 1, ?, ?)").run(
        id,
        id,
        at,
        archived ? at : null,
      );
    }
    for (const [machine, boardIds] of Object.entries(off)) {
      db.prepare(
        "INSERT INTO machines (id, instance_id, name, prefix, routes_json, known_as, created_at) VALUES (?, ?, ?, ?, '[]', 'x', ?)",
      ).run(machine, machine, machine, machine, at);
      for (const id of boardIds) db.prepare("INSERT INTO machine_boards VALUES (?, ?, ?, NULL)").run(machine, id, at);
    }
    // And to before automation variables and budgets went, which came after it.
    for (const column of ["off_because", "off_until_edited", "gone_variables_json"]) {
      db.exec(`ALTER TABLE sail_custom DROP COLUMN ${column}`);
    }
    db.exec("PRAGMA user_version = 14");
    db.close();
    const after = openServerDatabase(path);
    try {
      const rows = after.prepare("SELECT id, takes_work FROM machines").all() as { id: string; takes_work: number }[];
      return Object.fromEntries(rows.map((r) => [r.id, r.takes_work === 1]));
    } finally {
      after.close();
    }
  };

  it("keeps a machine off only where every board had it off", () => {
    expect(
      afterOneSwitch([{ id: "home" }, { id: "side" }, { id: "old", archived: true }], {
        every: ["home", "side"],
        some: ["home"],
        none: [],
      }),
    ).toEqual({ every: false, some: true, none: true });
    // One board alone had no switch, so what it had set before didn't count.
    expect(afterOneSwitch([{ id: "home" }], { alone: ["home"] })).toEqual({ alone: true });
  });

  it("lets the browsers signed in at the update manage Cortex, and nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    dirs.push(dir);
    const path = join(dir, "server.sqlite");
    const db = openServerDatabase(path);
    db.exec(BEFORE_CAN_MANAGE);
    for (const kind of ["browser", "client", "connector", "runner"]) {
      db.prepare("INSERT INTO devices (id, kind, name, secret_hash, created_at) VALUES (?, ?, ?, 'x', ?)").run(
        kind,
        kind,
        kind,
        "2026-12-01T00:00:00.000Z",
      );
    }
    db.exec("PRAGMA user_version = 18");
    db.close();
    const after = openServerDatabase(path);
    try {
      expect(after.prepare("SELECT id FROM devices WHERE can_manage = 1").all()).toEqual([{ id: "browser" }]);
    } finally {
      after.close();
    }
  });

  it("gives each machine there is a colour of its own, in the order they joined", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    dirs.push(dir);
    const path = join(dir, "server.sqlite");
    const db = openServerDatabase(path);
    db.exec(BEFORE_MACHINE_COLORS);
    // Stored newest first, two of them from the same moment.
    const joined = Array.from({ length: 13 }, (_, i) => ({ id: `m${i}`, at: `2026-12-${10 + Math.max(i, 1)}` }));
    for (const { id, at } of [joined[0]!, ...joined.slice(1).toReversed()]) {
      db.prepare(
        "INSERT INTO machines (id, instance_id, name, prefix, routes_json, known_as, created_at) VALUES (?, ?, ?, ?, '[]', 'x', ?)",
      ).run(id, id, id, id, at);
    }
    db.exec("PRAGMA user_version = 23");
    db.close();
    const after = openServerDatabase(path);
    try {
      const rows = after.prepare("SELECT id, color FROM machines").all() as { id: string; color: number }[];
      const colors = joined.map(({ id }) => rows.find((r) => r.id === id)!.color);
      expect(colors.slice(0, 3)).toEqual([210, 150, 25]);
      expect(new Set(colors.slice(0, 12)).size).toBe(12);
      // More machines than colours: they start over.
      expect(colors[12]).toBe(colors[0]);
    } finally {
      after.close();
    }
  });

  it("forgets where an automation that is off was last on, and keeps its switch", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    dirs.push(dir);
    const path = join(dir, "server.sqlite");
    const db = openServerDatabase(path);
    db.exec(BEFORE_NO_LAST_PLACES);
    db.exec(`
      INSERT INTO settings (key, value_json) VALUES ('sailLastPlaces', '{"custom:c1":{"mode":"on","places":["p1"]}}');
      INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at, last_on_mode, last_on_at)
      VALUES ('board', '', 'custom:c1', 'off', '{}', '2026-12-01', 'on', '2026-12-01');
      PRAGMA user_version = 21;
    `);
    db.close();
    const after = openServerDatabase(path);
    try {
      expect(after.prepare("SELECT key FROM settings WHERE key = 'sailLastPlaces'").all()).toEqual([]);
      expect(after.prepare("SELECT * FROM sail_settings").all()).toEqual([
        expect.objectContaining({ automation: "custom:c1", mode: "off", last_on_mode: "on" }),
      ]);
    } finally {
      after.close();
    }
  });
});
