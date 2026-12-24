import type { BoardDump } from "@repo/contracts";
import type { Db } from "../db/database.ts";

// Whether anything of Sail is switched on, which decides if boards that arrive pause it
// (docs/features/board-moves.md#what-it-keeps). By its rows alone, wherever they are: a switch of an archived project counts, so
// this may say on where nothing would run, and never off where something would.

const any = (db: Db, sql: string): boolean => db.prepare(`${sql} LIMIT 1`).get() !== undefined;

/** The switches in a database: a board's own, or, in the server's, those for every project. */
export const sailSwitchedOn = (db: Db): boolean =>
  any(db, "SELECT 1 FROM sail_settings WHERE mode IN ('on', 'preview')");

const recursOn = (db: Db): boolean => any(db, "SELECT 1 FROM sail_recurring WHERE enabled = 1");

/**
 * In the database of a board that comes, before its settings are shared: its switches, those for every project too, or a
 * recurring task, which has its own.
 */
export const sailOnBoard = (db: Db): boolean => sailSwitchedOn(db) || recursOn(db);

/**
 * In the database of a board that runs here. Its switches for every project are the server's (ADR 0050): rows of them
 * left from before are never read, so they don't count.
 */
export const sailOnRunningBoard = (db: Db): boolean =>
  any(db, "SELECT 1 FROM sail_settings WHERE scope_kind <> 'board' AND mode IN ('on', 'preview')") || recursOn(db);

/** The same of a dump. */
export const sailOnInDump = (dump: Pick<BoardDump, "sail_settings" | "sail_recurring">): boolean =>
  dump.sail_settings.some(({ mode }) => mode === "on" || mode === "preview") ||
  dump.sail_recurring.some(({ enabled }) => enabled === 1);
