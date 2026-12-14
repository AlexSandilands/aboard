import { describe, expect, it } from "vitest";
import {
  TimeZone,
  clockIn,
  fromClockIn,
  minuteOfDayIn,
  resolveTimeZone,
  sameTimeZone,
  startOfDayIn,
  minutesSlotsIn,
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

describe("the slots of an every-N-minutes schedule on a zone's clock", () => {
  const slots = (zone: string, every: number, at: string) => {
    const { latest, next } = minutesSlotsIn(zone, every, new Date(at));
    return [latest.toISOString().slice(0, 16), next.toISOString().slice(0, 16)];
  };

  it("counts from the zone's midnight", () => {
    // 05:30 ahead of UTC: 13:40 there.
    expect(slots("Asia/Kolkata", 60, "2026-01-05T08:10:00Z")).toEqual(["2026-01-05T07:30", "2026-01-05T08:30"]);
    expect(slots("Asia/Kolkata", 60, "2026-01-05T07:30:00Z")).toEqual(["2026-01-05T07:30", "2026-01-05T08:30"]);
    // The last slot of the day ends with it.
    expect(slots("Europe/London", 420, "2026-01-05T22:00:00Z")).toEqual(["2026-01-05T21:00", "2026-01-06T00:00"]);
  });

  it("has each slot once when the clock skips an hour, and twice when it repeats one", () => {
    const walk = (zone: string, every: number, from: string, hours: number) => {
      const seen = [new Date(from)];
      const end = seen[0]!.getTime() + hours * 3_600_000;
      while (seen.at(-1)!.getTime() < end) {
        const { next } = minutesSlotsIn(zone, every, seen.at(-1)!);
        expect(next.getTime()).toBeGreaterThan(seen.at(-1)!.getTime());
        expect(minutesSlotsIn(zone, every, next).latest).toEqual(next);
        expect(minutesSlotsIn(zone, every, new Date(next.getTime() - 1)).latest).toEqual(seen.at(-1));
        seen.push(next);
      }
      return seen.length - 1;
    };
    // London: forward on 29 March, back on 25 October.
    expect(walk("Europe/London", 30, "2026-03-29T00:00:00Z", 4)).toBe(8);
    expect(walk("Europe/London", 30, "2026-10-25T00:00:00Z", 4)).toBe(8);
  });
});
