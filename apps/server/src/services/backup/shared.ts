import type { BackupRow, BoardDump } from "@repo/contracts";
import { transaction, type Db } from "../../db/database.ts";
import { SHARED_SETTINGS } from "../settingOwners.ts";
import { EXPORTED_SETTINGS } from "../settings.ts";
import { insertRows } from "./rows.ts";

// The rows of what every board shares (ADR 0050), whole: the tables that hold them are the same in the server's database
// and in a board's, where versions from before keep theirs, and in a dump, which has them so it can be restored alone.

export interface SharedRows {
  settings: BackupRow[];
  /** Sail's switches for every project. */
  sail_settings: BackupRow[];
  sail_custom: BackupRow[];
  skills: BackupRow[];
}

/** The shared settings a backup carries; the others (the T3 token, Pause Sail) stay as they are in a restore. */
export const SHARED_EXPORTED: ReadonlySet<string> = new Set(
  SHARED_SETTINGS.filter((key) => EXPORTED_SETTINGS.has(key)),
);

const forEveryProject = (row: BackupRow): boolean => row.scope_kind === "board";

const rowsIn = (db: Db, sql: string): BackupRow[] => db.prepare(sql).all() as BackupRow[];

export const sharedRowsOf = (db: Db): SharedRows => ({
  settings: rowsIn(db, "SELECT * FROM settings"),
  sail_settings: rowsIn(db, "SELECT * FROM sail_settings").filter(forEveryProject),
  sail_custom: rowsIn(db, "SELECT * FROM sail_custom ORDER BY created_at, rowid"),
  skills: rowsIn(db, "SELECT * FROM skills"),
});

/** A dump's, which has to be at this version's schema. */
export const sharedRowsIn = ({ settings, sail_settings, sail_custom, skills }: BoardDump): SharedRows => ({
  settings,
  sail_settings: sail_settings.filter(forEveryProject),
  sail_custom,
  skills,
});

/** Puts `rows` in the place of those in `db`: of the settings, the ones in `keys` alone. */
export function replaceSharedRows(db: Db, rows: SharedRows, keys: Iterable<string>): void {
  const settings = new Set(keys);
  transaction(db, () => {
    // A board's switches for a project or an epic, which go with the automations as those are cleared (a trigger).
    const own = rowsIn(db, "SELECT * FROM sail_settings").filter((row) => !forEveryProject(row));
    db.exec("DELETE FROM sail_custom; DELETE FROM sail_settings; DELETE FROM skills");
    const clear = db.prepare("DELETE FROM settings WHERE key = ?");
    for (const key of settings) clear.run(key);
    insertRows(
      db,
      "settings",
      rows.settings.filter((row) => settings.has(String(row.key))),
    );
    insertRows(db, "sail_custom", rows.sail_custom);
    insertRows(db, "sail_settings", [...own, ...rows.sail_settings]);
    insertRows(db, "skills", rows.skills);
  });
}
