import { TimeZone, resolveTimeZone } from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";

// A cloud server's time zone (docs/features/cortex.md#time-zone). The whole process is switched: schedules, caps, quiet
// hours and Stats all read the local time of a `Date`. SQLite's 'localtime' doesn't follow, so no query may use it.

export const TIME_ZONE_KEY = "timeZone";

/** The stored zone; null when none is set, or it is one this Node doesn't know. */
export const storedTimeZone = (repos: Pick<Repos, "settings">): string | null =>
  TimeZone.safeParse(repos.settings.get(TIME_ZONE_KEY)).data ?? null;

/** Puts this process in a zone, at once. Node takes one it can't read for UTC without a word, so it gets its own name. */
export function applyTimeZone(zone: string): void {
  process.env.TZ = resolveTimeZone(zone) ?? zone;
}

/** Runs a write that may move the clock, and puts the clock back when it fails. */
export function keepingClock<T>(write: () => T): T {
  const before = process.env.TZ;
  try {
    return write();
  } catch (error) {
    if (process.env.TZ !== before) {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
    throw error;
  }
}
