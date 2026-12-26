import { describe, expect, it } from "vitest";
import { coveredBy, type LargeMap, nextLargeMap, PANEL, settingsCoverAll, SHUT } from "./largeMap.logic";

const map: LargeMap = { open: true, settings: false };
const withSettings: LargeMap = { open: true, settings: true };

describe("the large map", () => {
  it("closes one layer for each Escape: the settings, then the map", () => {
    const once = nextLargeMap(withSettings, { to: "back" });
    expect(once).toEqual(map);
    expect(nextLargeMap(once, { to: "back" })).toEqual(SHUT);
  });

  it("closes both at once with its button", () => {
    expect(nextLargeMap(withSettings, { to: "close" })).toEqual(SHUT);
  });

  it("opens with the settings of the machine that was picked, and shows them for a pick", () => {
    expect(nextLargeMap(SHUT, { to: "open", settings: true })).toEqual(withSettings);
    expect(nextLargeMap(map, { to: "pick" })).toEqual(withSettings);
    expect(nextLargeMap(withSettings, { to: "close-settings" })).toEqual(map);
  });

  it("stays shut for a pick on the page's own map", () => {
    expect(nextLargeMap(SHUT, { to: "pick" })).toEqual(SHUT);
  });

  it("has the settings beside the map, or over all of it on a phone", () => {
    const [laptop, phone] = [
      { width: 1280, height: 740 },
      { width: 390, height: 700 },
    ];
    expect(coveredBy(withSettings, laptop)).toBe(PANEL);
    expect(coveredBy(map, laptop)).toBe(0);
    expect(settingsCoverAll(phone)).toBe(true);
    expect(coveredBy(withSettings, phone)).toBe(0);
  });
});
