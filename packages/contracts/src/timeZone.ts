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
