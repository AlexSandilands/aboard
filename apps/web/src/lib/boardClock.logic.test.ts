import { describe, expect, it } from "vitest";
import { boardToday, BROWSER_CLOCK, clockName, clockOf, clockPhrase, withZone } from "./boardClock.logic";

describe("clockOf", () => {
  it("names the zone only when the browser is in another one", () => {
    expect(clockOf("Europe/London", "Europe/London")).toEqual({ timeZone: "Europe/London", named: null });
    expect(clockOf("Europe/London", "America/New_York")).toEqual({
      timeZone: "Europe/London",
      named: "Europe/London",
    });
  });

  it("takes two names of one zone as the same", () => {
    expect(clockOf("Asia/Kolkata", "Asia/Calcutta").named).toBeNull();
    expect(clockOf("Asia/Calcutta", "Asia/Kolkata").named).toBeNull();
  });

  it("goes by the browser's clock without a zone, or with one this browser doesn't know", () => {
    expect(clockOf(null, "Europe/London")).toEqual(BROWSER_CLOCK);
    expect(clockOf(undefined, "Europe/London")).toEqual(BROWSER_CLOCK);
    expect(clockOf("Mars/Olympus_Mons", "Europe/London")).toEqual(BROWSER_CLOCK);
  });
});

describe("wording", () => {
  const same = clockOf("Europe/London", "Europe/London");
  const away = clockOf("Europe/London", "Asia/Tokyo");

  it("puts the zone behind a time only where it has to be", () => {
    expect(withZone("Mondays at 09:00", away)).toBe("Mondays at 09:00 (Europe/London)");
    expect(withZone("Mondays at 09:00", same)).toBe("Mondays at 09:00");
    expect(withZone("Mondays at 09:00", BROWSER_CLOCK)).toBe("Mondays at 09:00");
  });

  it("says whose clock it is", () => {
    expect([BROWSER_CLOCK, same, away].map(clockName)).toEqual(["Local time", "Local time", "Europe/London time"]);
    expect([BROWSER_CLOCK, same, away].map(clockPhrase)).toEqual([
      "the server's local time",
      "this board's time zone",
      "Europe/London",
    ]);
  });
});

it("boardToday is the calendar day on the board's clock", () => {
  const now = new Date("2026-10-14T20:00:00.000Z");
  const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()];
  expect(ymd(boardToday(clockOf("Asia/Tokyo", "Europe/London"), now))).toEqual([2026, 10, 15]);
  expect(ymd(boardToday(clockOf("America/New_York", "Europe/London"), now))).toEqual([2026, 10, 14]);
  expect(boardToday(BROWSER_CLOCK, now)).toBe(now);
});
