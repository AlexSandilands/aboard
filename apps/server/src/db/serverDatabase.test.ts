import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openServerDatabase, SERVER_SCHEMA_VERSION } from "./serverDatabase.ts";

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

describe("the server database", () => {
  it("drops the boards a machine once reported from a database that has them", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    dirs.push(dir);
    const path = join(dir, "server.sqlite");
    // As the version before the drop wrote it: the columns there, and that migration and the ones after it not yet run.
    const db = openServerDatabase(path);
    db.exec("ALTER TABLE machines ADD COLUMN boards_json TEXT; ALTER TABLE machines ADD COLUMN boards_at TEXT;");
    db.exec("DROP TABLE trust_lowerings; ALTER TABLE devices DROP COLUMN replaces;");
    db.exec("DROP TABLE sail_custom; DROP TABLE sail_settings; DROP TABLE skills;");
    db.exec(`PRAGMA user_version = ${SERVER_SCHEMA_VERSION - 3}`);
    db.close();

    const columns = machineColumns(path);
    expect(columns).not.toContain("boards_json");
    expect(columns).not.toContain("boards_at");
    expect(columns).toContain("share_sessions");
  });
});
