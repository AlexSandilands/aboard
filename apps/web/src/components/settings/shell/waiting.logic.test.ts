import { describe, expect, it } from "vitest";
import { settingsMark, waitingCounts } from "./waiting.logic";

describe("waitingCounts", () => {
  it("has no entry for a page with nothing waiting, as on a device that can't answer an ask", () => {
    expect(waitingCounts({ suggestions: 0, asks: 0 })).toEqual({});
  });

  it("counts the devices that ask on Sign-in & devices, and open suggestions on Skills", () => {
    expect(waitingCounts({ suggestions: 0, asks: 1 })).toEqual({ devices: 1 });
    expect(waitingCounts({ suggestions: 3, asks: 2 })).toEqual({ skills: 3, devices: 2 });
  });
});

describe("settingsMark", () => {
  it("is nothing while nothing waits and everything is set up", () => {
    expect(settingsMark({ asks: 0, notSetUp: false })).toBeNull();
  });

  it("names the devices that ask, one or two", () => {
    expect(settingsMark({ asks: 1, notSetUp: false })).toEqual({
      tone: "info",
      label: "a device asks to manage Cortex",
    });
    expect(settingsMark({ asks: 2, notSetUp: false })).toEqual({
      tone: "info",
      label: "2 devices ask to manage Cortex",
    });
  });

  it("shows an ask over what isn't set up, and says both", () => {
    expect(settingsMark({ asks: 0, notSetUp: true })).toEqual({
      tone: "warning",
      label: "not everything is set up yet",
    });
    expect(settingsMark({ asks: 1, notSetUp: true })).toEqual({
      tone: "info",
      label: "a device asks to manage Cortex, not everything is set up yet",
    });
  });
});
