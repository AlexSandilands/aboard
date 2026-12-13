import { expect, it } from "vitest";
import { migrate, openDatabase } from "./database.ts";

it("070 adds an empty repository to each project and keeps its folder", () => {
  const db = openDatabase(":memory:", { migrateTo: "069_sail_fleet_logbook.sql" });
  try {
    db.prepare(
      `INSERT INTO projects (id, title, workspace_root, workspace_key, position, collapsed, created_at, updated_at)
       VALUES ('p1', 'App', '/code/App', '/code/App', 'a0', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    migrate(db);
    expect({
      ...db.prepare("SELECT title, workspace_root, workspace_key, repository FROM projects").get(),
    }).toEqual({ title: "App", workspace_root: "/code/App", workspace_key: "/code/App", repository: null });
  } finally {
    db.close();
  }
});
