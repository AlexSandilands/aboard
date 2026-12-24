import type { BoardDump } from "@repo/contracts";
import type { Db } from "../db/database.ts";

// Whether anything of Sail is switched on, which decides if boards that arrive pause it
// (docs/features/board-moves.md#what-it-keeps). By its rows alone, wherever they are: a switch of an archived project counts, so
// this may say on where nothing would run, and never off where something would.

const any = (db: Db, sql: string): boolean => db.prepare(`${sql} LIMIT 1`).get() !== undefined;

/** The switches in a database: a board's own, or, in the server's, those for every project. */
export const sailSwitchedOn = (db: Db): boolean =>
  any(db, "SELECT 1 FROM sail_settings WHERE mode IN ('on', 'preview')");

/** In a board's database: its switches, or a recurring task, which has its own. */
export const sailOnBoard = (db: Db): boolean =>
  sailSwitchedOn(db) || any(db, "SELECT 1 FROM sail_recurring WHERE enabled = 1");

/** The same of a dump. */
export const sailOnInDump = (dump: Pick<BoardDump, "sail_settings" | "sail_recurring">): boolean =>
  dump.sail_settings.some(({ mode }) => mode === "on" || mode === "preview") ||
  dump.sail_recurring.some(({ enabled }) => enabled === 1);
