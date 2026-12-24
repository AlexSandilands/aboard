import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { openServerDatabase } from "../db/serverDatabase.ts";
import { SETTING_OWNERS } from "./settingOwners.ts";

const SRC = join(import.meta.dirname, "..");
const sources = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
  .map((file) => ({ file, code: readFileSync(join(SRC, file), "utf8") }));

/** A key as the code names it: its text, or that of the constant it is in, looked for in the same file first. */
function keyOf(named: string, file: string): string | undefined {
  if (named.startsWith('"')) return named.slice(1, -1);
  const own = sources.filter((s) => s.file === file);
  return [...own, ...sources]
    .map(({ code }) => new RegExp(`const ${named}(?:: [^=]+)? = "([^"]+)"`).exec(code)?.[1])
    .find((key) => key !== undefined);
}

describe("whose each setting is", () => {
  // One nobody listed would be read from the board's database: each board would have its own, with nothing to say so.
  it("lists every setting a service reads or writes", () => {
    const used = sources.flatMap(({ file, code }) =>
      [...code.matchAll(/([\w.!()]*)\bsettings\s*\.(?:all\(\)\s*\.)?(?:get|set|delete)\(\s*("[^"]+"|[A-Z][A-Z_\d]+)/g)]
        // The server's own bookkeeping (its boards, a bring), which only it reads, straight from its database.
        .filter(([, from]) => !/\bstore\.$/.test(from!) && file !== join("fleet", "cortex", "connections.ts"))
        .map(([, , named]) => ({ file, key: keyOf(named!, file) ?? named! })),
    );
    expect(new Set(used.map((u) => u.key)).size).toBeGreaterThan(40);
    expect(used.filter(({ key }) => !Object.hasOwn(SETTING_OWNERS, key))).toEqual([]);
  });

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
