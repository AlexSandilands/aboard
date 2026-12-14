import { localTimeZone, resolveTimeZone, sameTimeZone } from "@repo/contracts";

// Which clock the board's schedules go by. On a board on a computer that is the browser's own; one in the cloud has a
// time zone of its own (docs/features/cortex.md#time-zone), and its times show in that wherever the browser is.

export interface BoardClock {
  /** The zone to show the board's times in; undefined is the browser's. */
  timeZone: string | undefined;
  /** Its name, only when the browser is in another zone: without it the times would be read as the browser's. */
  named: string | null;
}

export const BROWSER_CLOCK: BoardClock = { timeZone: undefined, named: null };

/** The clock of a board with this time zone set. A zone this browser doesn't know can't be shown in. */
export function clockOf(zone: string | null | undefined, browser: string = localTimeZone()): BoardClock {
  if (!zone || resolveTimeZone(zone) === null) return BROWSER_CLOCK;
  return { timeZone: zone, named: sameTimeZone(zone, browser) ? null : zone };
}

/** `text`, with the zone named behind it where it has to be: "Mondays at 09:00 (Europe/London)". */
export const withZone = (text: string, clock: BoardClock): string => (clock.named ? `${text} (${clock.named})` : text);

/** Whose time a time of day is in, to start a hint with: "Europe/London time" when it isn't the browser's. */
export const clockName = (clock: BoardClock): string => (clock.named ? `${clock.named} time` : "Local time");

/** The same, in a sentence. A board without a zone of its own goes by its computer's clock. */
export function clockPhrase(clock: BoardClock): string {
  if (clock.named) return clock.named;
  return clock.timeZone ? "this board's time zone" : "the server's local time";
}

/** A formatter for each zone it is asked for, made once. */
export function zonedFormat(
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): (timeZone?: string) => Intl.DateTimeFormat {
  const made = new Map<string | undefined, Intl.DateTimeFormat>();
  return (timeZone) => {
    let format = made.get(timeZone);
    if (!format) {
      format = new Intl.DateTimeFormat(locale, timeZone ? { ...options, timeZone } : options);
      made.set(timeZone, format);
    }
    return format;
  };
}

const YMD = zonedFormat("en-US", { year: "numeric", month: "numeric", day: "numeric" });

/** The calendar day it is at `now` on the board's clock, as that day in the browser's. */
export function boardToday(clock: BoardClock, now: Date = new Date()): Date {
  if (!clock.timeZone) return now;
  const {
    year = 0,
    month = 1,
    day = 1,
  } = Object.fromEntries(
    YMD(clock.timeZone)
      .formatToParts(now)
      .map((p) => [p.type, Number(p.value)]),
  );
  return new Date(year, month - 1, day);
}
