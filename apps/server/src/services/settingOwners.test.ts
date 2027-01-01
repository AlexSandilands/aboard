import { describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { openServerDatabase } from "../db/serverDatabase.ts";

describe("whose each setting is", () => {
  // A backup, a board file and the settings a first board brings carry these rows between the two as they are.
  it.each(["settings", "sail_settings", "sail_custom", "skills"])(
    "has the same columns of %s in the server's database as in a board's",
    (table) => {
      const columns = (db: Db) =>
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          // A strict table's key takes no null, whatever it says; a board's older tables aren't strict.
          .map((c) => `${String(c.name)} ${String(c.type)} ${c.notnull === 1 || c.pk === 1} ${String(c.pk)}`);
      const [server, board] = [openServerDatabase(":memory:"), openDatabase(":memory:")];
      expect(columns(server).toSorted()).toEqual(columns(board).toSorted());
      server.close();
      board.close();
    },
  );
});
