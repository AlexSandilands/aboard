import { describe, expect, it } from "vitest";
import { fillsTimeZone, filterZones, optionFor, zoneOptions } from "./timeZone.logic";

const options = zoneOptions(["America/New_York", "Asia/Calcutta", "Europe/Kiev", "Europe/London"]);
const names = (query: string) => filterZones(options, query).map((o) => o.value);

describe("zoneOptions", () => {
  it("leads with UTC and lists renamed zones by their new name", () => {
    expect(options.map((o) => o.value)).toEqual([
      "UTC",
      "America/New_York",
      "Asia/Kolkata",
      "Europe/Kyiv",
      "Europe/London",
    ]);
  });

  it("lists each zone once where a browser has both names, or UTC", () => {
    expect(zoneOptions(["Asia/Calcutta", "Asia/Kolkata", "UTC"]).map((o) => o.value)).toEqual(["UTC", "Asia/Kolkata"]);
  });

  it("finds this machine's whole list", () => {
    const all = zoneOptions();
    expect(all.length).toBeGreaterThan(300);
    expect(new Set(all.map((o) => o.value)).size).toBe(all.length);
  });
});

describe("filterZones", () => {
  it("matches every word typed, with or without the underscore", () => {
    expect(names("new york")).toEqual(["America/New_York"]);
    expect(names("New_York")).toEqual(["America/New_York"]);
    expect(names("europe lon")).toEqual(["Europe/London"]);
    expect(names("")).toHaveLength(options.length);
    expect(names("atlantis")).toEqual([]);
  });

  it("finds a zone by its old name too", () => {
    expect(names("calcutta")).toEqual(["Asia/Kolkata"]);
    expect(names("kyiv")).toEqual(["Europe/Kyiv"]);
    expect(names("kiev")).toEqual(["Europe/Kyiv"]);
  });

  it("takes a zone's exact name though the browser doesn't list it", () => {
    expect(names("Pacific/Auckland")).toEqual(["Pacific/Auckland"]);
  });
});

it("optionFor finds a stored zone by either name", () => {
  expect(optionFor(options, "Asia/Calcutta").value).toBe("Asia/Kolkata");
  expect(optionFor(options, "Asia/Kolkata").value).toBe("Asia/Kolkata");
  expect(optionFor(options, "Pacific/Auckland")).toEqual({ value: "Pacific/Auckland" });
});

describe("fillsTimeZone", () => {
  it("waits until the server has said the page's board is open", () => {
    expect(fillsTimeZone({ unset: true, offered: false, boardState: undefined })).toBe(false);
    expect(fillsTimeZone({ unset: true, offered: false, boardState: "archived" })).toBe(false);
    expect(fillsTimeZone({ unset: true, offered: false, boardState: "open" })).toBe(true);
  });

  it("offers once, and only while the zone is unset", () => {
    expect(fillsTimeZone({ unset: true, offered: true, boardState: "open" })).toBe(false);
    expect(fillsTimeZone({ unset: false, offered: false, boardState: "open" })).toBe(false);
  });
});
