import type { AppContext } from "../app.ts";
import { transaction, type Db } from "../db/database.ts";
import { createSettingsRepo } from "../db/repos/settings.ts";
import { createSql } from "../db/repos/sql.ts";

/** In a board's settings: the last move of the server's clock that its schedules started again from; null for none. */
const FOLLOWED_KEY = "zoneFollowed";

type Board = Pick<AppContext, "services"> & { db: Db };

const note = ({ db, services }: Board): void => {
  const settings = createSettingsRepo(createSql(db));
  transaction(db, () => settings.set(FOLLOWED_KEY, services.settings.timeZoneChangedAt()));
};

/** Tells a running board of the server's new time zone; its schedules start again from now if that `moved` the clock. */
export function followZone(board: Board, zone: string, moved: boolean): void {
  board.services.settings.timeZoneIs(zone, moved);
  note(board);
}

/** Catches a board up that wasn't running when the clock moved: it was archived, or couldn't be opened. */
export function catchUpWithZone(board: Board): void {
  const { settings } = board.services;
  const followed = createSettingsRepo(createSql(board.db)).get(FOLLOWED_KEY);
  // Never noted: a new board, or one from before this, which followed every change as it happened.
  if (followed === undefined) return note(board);
  if (followed === settings.timeZoneChangedAt()) return;
  const { timeZone } = settings.get();
  if (timeZone) followZone(board, timeZone, true);
}
