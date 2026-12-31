import { describe, expect, it } from "vitest";
import { createStartupWindow } from "./startupWindow.ts";

const started = (hiddenArg: boolean, openedAtLogin: boolean) =>
  createStartupWindow({ hiddenArg, openedAtLogin: () => openedAtLogin });

describe("the first window", () => {
  it("shows on a normal launch", () => {
    expect(started(false, false).open()).toBe(true);
  });

  it("stays hidden when a Mac's login item opened the app, which passes no arguments", () => {
    expect(started(false, true).open()).toBe(false);
  });

  it("stays hidden with the login item's argument elsewhere", () => {
    expect(started(true, false).open()).toBe(false);
  });

  it.each([
    ["a Mac's login item", false, true],
    ["the login item's argument", true, false],
  ])("shows after %s when it was asked for before it could open", (_by, hiddenArg, openedAtLogin) => {
    const startup = started(hiddenArg, openedAtLogin);
    expect(startup.ask()).toBe(false);
    expect(startup.open()).toBe(true);
  });

  it("may open at once when it is asked for later", () => {
    const startup = started(false, true);
    expect(startup.open()).toBe(false);
    expect(startup.ask()).toBe(true);
  });
});
