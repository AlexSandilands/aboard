import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openDatabase } from "../db/database.ts";
import { boardDatabase, SERVER_DB_FILE } from "../boards/onDisk.ts";
import { openServerStore } from "../boards/store.ts";
import { seedDatabase, type ScenarioName, type SeedOptions } from "./seeds.ts";

// The other boards of `pnpm sandbox --boards`, beside the seeded one: one to switch to, an archived one, and one whose
// files are gone, so it can't be opened.

const OTHERS: ReadonlyArray<{
  id: string;
  name: string;
  color: number;
  scenario: ScenarioName | null;
  /** Days ago. */
  made: number;
  used: number;
  archived?: number;
}> = [
  { id: "personal", name: "Personal", color: 150, scenario: "personal", made: 40, used: 0 },
  { id: "oldwork1", name: "Old work", color: 25, scenario: "review", made: 400, used: 95, archived: 90 },
  { id: "lost0001", name: "Side projects", color: 275, scenario: null, made: 120, used: 12 },
];

/**
 * Adds them to a data dir no server uses yet. The board in the data dir itself joins the list when the server starts.
 * `opts` are the seeds', so their tasks run on this computer's runner too. With `large`, the one to switch to is as large
 * as the `large` scenario's own, as on a server with two boards in daily use.
 */
export function seedBoards(
  dataDir: string,
  { large = false, ...opts }: Pick<SeedOptions, "thisComputer"> & { large?: boolean } = {},
): void {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  mkdirSync(dataDir, { recursive: true });
  // The server's first, when no scenario was seeded into it: without its database it wouldn't be one of several.
  const first = boardDatabase(dataDir, { id: "", first: true });
  if (!existsSync(first)) openDatabase(first).close();
  const store = openServerStore(join(dataDir, SERVER_DB_FILE));
  try {
    for (const { id, name, color, scenario, made, used, archived } of OTHERS) {
      const path = boardDatabase(dataDir, { id, first: false });
      if (scenario) {
        mkdirSync(dirname(path), { recursive: true });
        seedDatabase(path, large && id === "personal" ? "large" : scenario, opts);
      }
      store.write(() =>
        store.boards.add({
          id,
          name,
          color,
          first: false,
          createdAt: daysAgo(made),
          lastUsedAt: daysAgo(used),
          archivedAt: archived === undefined ? null : daysAgo(archived),
        }),
      );
    }
  } finally {
    store.close();
  }
}
