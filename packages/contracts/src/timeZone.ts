import { z } from "zod";

// The time zone of a cloud server (docs/features/cortex.md#time-zone). Names are IANA's; one zone can have several
// ("Asia/Kolkata" and "Asia/Calcutta"), and engines differ in which of them they answer with, so compare with
// `sameTimeZone`, never as text.

/** Every part starts with a capital, as names do. `Intl` also takes any letter case, and offsets like `+05:30`. */
const NAME = /^[A-Z][\w+-]*(?:\/[A-Z][\w+-]*)*$/;

/** The name this engine uses for a zone, or null when it doesn't know it. */
export function resolveTimeZone(zone: string): string | null {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone ?? null;
  } catch {
    return null;
  }
}

function isTimeZoneName(zone: string): boolean {
  if (!NAME.test(zone)) return false;
  const resolved = resolveTimeZone(zone);
  return resolved !== null && (resolved === zone || resolved.toLowerCase() !== zone.toLowerCase());
}

/** A zone's name, such as `Europe/London` or `UTC`. */
export const TimeZone = z.string().refine(isTimeZoneName, "Use a time zone's name, like Europe/London");

/** The zone this process or browser goes by. */
export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

interface ZonedInstant {
  equals(other: ZonedInstant): boolean;
}
/** The part of `Temporal` used here: not every engine has it. */
type TemporalLike = {
  Instant: { fromEpochMilliseconds(ms: number): { toZonedDateTimeISO(zone: string): ZonedInstant } };
};

/** Whether two names mean the same zone. */
export function sameTimeZone(a: string, b: string): boolean {
  const [x, y] = [resolveTimeZone(a), resolveTimeZone(b)];
  if (x === null || y === null) return a === b;
  if (x === y) return true;
  // An engine that keeps the name it was given, rather than one name per zone, has Temporal to compare them.
  const temporal = (globalThis as { Temporal?: TemporalLike }).Temporal;
  if (!temporal) return false;
  const epoch = temporal.Instant.fromEpochMilliseconds(0);
  return epoch.toZonedDateTimeISO(a).equals(epoch.toZonedDateTimeISO(b));
}

/** `POST /api/settings/time-zone`: sets the zone only while there is none. */
export const FillTimeZoneInput = z.object({ timeZone: TimeZone });
export type FillTimeZoneInput = z.infer<typeof FillTimeZoneInput>;

const DAY_MS = 24 * 60 * 60_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** What a zone's clock shows at an instant, as the milliseconds UTC's would show it at. */
function shownAt(zone: string, at: number): number {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(zone, formatter);
  }
  const parts = new Map(formatter.formatToParts(at).map((part) => [part.type, Number(part.value)]));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.get(type)!;
  const seconds = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return seconds + (((at % 1000) + 1000) % 1000);
}

/** The instant a zone's clock shows `shown` at (as `shownAt`); in the hour a clock skips, the one just after it. */
function instantOf(zone: string, shown: number): number {
  const offset = (at: number) => shownAt(zone, at) - at;
  const guess = shown - offset(shown);
  return shown - offset(guess);
}

/**
 * A machine's clock at an instant, in a `Date` whose local getters read as that clock does. For code that asks a `Date`
 * for its hours or its day; it isn't an instant, so `fromClockIn` turns what is worked out from it back into one.
 */
export function clockIn(zone: string, at: Date): Date {
  const shown = new Date(shownAt(zone, at.getTime()));
  return new Date(
    shown.getUTCFullYear(),
    shown.getUTCMonth(),
    shown.getUTCDate(),
    shown.getUTCHours(),
    shown.getUTCMinutes(),
    shown.getUTCSeconds(),
    shown.getUTCMilliseconds(),
  );
}

/** The instant at which the zone's clock shows what `clock`'s local getters read. */
export const fromClockIn = (zone: string, clock: Date): Date =>
  new Date(
    instantOf(
      zone,
      Date.UTC(
        clock.getFullYear(),
        clock.getMonth(),
        clock.getDate(),
        clock.getHours(),
        clock.getMinutes(),
        clock.getSeconds(),
        clock.getMilliseconds(),
      ),
    ),
  );

/** Minutes since midnight on the zone's clock. */
export const minuteOfDayIn = (zone: string, at: Date): number =>
  Math.floor((((shownAt(zone, at.getTime()) % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);

/** The instant the zone's day at `at` began. */
export const startOfDayIn = (zone: string, at: Date): Date => {
  const shown = shownAt(zone, at.getTime());
  return new Date(instantOf(zone, Math.floor(shown / DAY_MS) * DAY_MS));
};

/**
 * The slots of an every-N-minutes schedule around `at`, counted from midnight on the zone's clock: the latest one at or
 * before it, and the first one after it. As instants, so the hour a clock repeats has its slots twice, and the one it
 * skips has none.
 */
export function minutesSlotsIn(zone: string, everyMinutes: number, at: Date): { latest: Date; next: Date } {
  const step = everyMinutes * 60_000;
  const slotOf = (shown: number): { start: number; end: number } => {
    const midnight = Math.floor(shown / DAY_MS) * DAY_MS;
    const start = midnight + Math.floor((shown - midnight) / step) * step;
    return { start, end: Math.min(start + step, midnight + DAY_MS) };
  };
  const now = at.getTime();
  const shown = shownAt(zone, now);
  const { start, end } = slotOf(shown);
  // Counted from now, which is right unless the clock changed in between: then the slot is found by what it shows.
  const before = now - (shown - start);
  const latest = shownAt(zone, before) === start ? before : instantOf(zone, start);
  const after = now + (end - shown);
  const shownAfter = shownAt(zone, after);
  const next = slotOf(shownAfter).start === shownAfter ? after : instantOf(zone, end);
  return { latest: new Date(latest), next: new Date(next) };
}
