import { describe, expect, it } from "vitest";
import {
  TimeZone,
  clockIn,
  fromClockIn,
  minuteOfDayIn,
  resolveTimeZone,
  sameTimeZone,
  startOfDayIn,
} from "./timeZone.ts";

describe("sameTimeZone", () => {
  it("takes two names of one zone as the same", () => {
    expect(sameTimeZone("Asia/Calcutta", "Asia/Kolkata")).toBe(true);
    expect(sameTimeZone("Europe/London", "Europe/London")).toBe(true);
  });

  it("tells zones apart that only agree for now", () => {
    expect(sameTimeZone("Europe/London", "Europe/Lisbon")).toBe(false);
    expect(sameTimeZone("Europe/London", "America/New_York")).toBe(false);
  });
});

it("TimeZone takes names and refuses the rest", () => {
  for (const zone of ["UTC", "Europe/London", "America/Argentina/Buenos_Aires"]) {
    expect(TimeZone.safeParse(zone).success).toBe(true);
  }
  for (const zone of ["", "europe/london", "+01:00", "Mars/Olympus_Mons"]) {
    expect(TimeZone.safeParse(zone).success).toBe(false);
  }
  expect(resolveTimeZone("Mars/Olympus_Mons")).toBeNull();
});

describe("a machine's clock", () => {
  const at = new Date("2026-07-01T03:30:15.250Z");

  it("reads as the zone's, and back", () => {
    const clock = clockIn("America/New_York", at);
    expect([clock.getDate(), clock.getHours(), clock.getMinutes()]).toEqual([30, 23, 30]);
    expect(fromClockIn("America/New_York", clock)).toEqual(at);
    expect(minuteOfDayIn("Asia/Kolkata", at)).toBe(9 * 60);
  });

  it("finds the start of the zone's day, also on the days its clock moves", () => {
    expect(startOfDayIn("America/New_York", at).toISOString()).toBe("2026-06-30T04:00:00.000Z");
    expect(startOfDayIn("Asia/Kolkata", at).toISOString()).toBe("2026-06-30T18:30:00.000Z");
    expect(startOfDayIn("Europe/London", new Date("2026-03-29T12:00:00Z")).toISOString()).toBe(
      "2026-03-29T00:00:00.000Z",
    );
    expect(startOfDayIn("Europe/London", new Date("2026-10-25T12:00:00Z")).toISOString()).toBe(
      "2026-10-24T23:00:00.000Z",
    );
  });
});
