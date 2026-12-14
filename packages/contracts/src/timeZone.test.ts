import { describe, expect, it } from "vitest";
import { TimeZone, resolveTimeZone, sameTimeZone } from "./timeZone.ts";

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
