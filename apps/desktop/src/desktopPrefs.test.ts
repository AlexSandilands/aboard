import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePrefs, readPrefs, writePrefs } from "./desktopPrefs.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desktop-prefs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const DEFAULTS = {
  trayIcon: "colour",
  autoCheckUpdates: true,
  notifiedUpdate: null,
  lastSeenVersion: null,
  showReleaseNotes: true,
  insiders: false,
  cacheVersion: null,
};

describe("parsePrefs", () => {
  it("keeps a known tray icon style", () => {
    expect(parsePrefs({ trayIcon: "white" }).trayIcon).toBe("white");
    expect(parsePrefs({ trayIcon: "black" }).trayIcon).toBe("black");
  });

  it("falls back to the defaults for anything else", () => {
    for (const value of [null, "white", 3, [], {}, { trayIcon: "auto" }, { trayIcon: 1 }]) {
      expect(parsePrefs(value)).toEqual(DEFAULTS);
    }
  });

  it("keeps the update settings, checking automatically unless told not to", () => {
    expect(parsePrefs({ autoCheckUpdates: false, notifiedUpdate: "1.5.0" })).toEqual({
      ...DEFAULTS,
      autoCheckUpdates: false,
      notifiedUpdate: "1.5.0",
    });
    expect(parsePrefs({ autoCheckUpdates: "no", notifiedUpdate: 3 })).toEqual(DEFAULTS);
  });

  it("keeps the release notes settings, showing them unless told not to", () => {
    expect(parsePrefs({ lastSeenVersion: "0.11.0", showReleaseNotes: false })).toEqual({
      ...DEFAULTS,
      lastSeenVersion: "0.11.0",
      showReleaseNotes: false,
    });
    expect(parsePrefs({ lastSeenVersion: 11, showReleaseNotes: "no" })).toEqual(DEFAULTS);
    expect(parsePrefs({ lastSeenVersion: "x".repeat(51) })).toEqual(DEFAULTS);
  });

  it("keeps Insiders, off unless told otherwise", () => {
    expect(parsePrefs({ insiders: true })).toEqual({ ...DEFAULTS, insiders: true });
    expect(parsePrefs({ insiders: "yes" })).toEqual(DEFAULTS);
  });

  it("keeps the version the cache was last cleared for", () => {
    expect(parsePrefs({ cacheVersion: "1.2.0" })).toEqual({ ...DEFAULTS, cacheVersion: "1.2.0" });
    expect(parsePrefs({ cacheVersion: 12 })).toEqual(DEFAULTS);
    expect(parsePrefs({ cacheVersion: "x".repeat(51) })).toEqual(DEFAULTS);
  });

  it("reads a file from before release notes as a fresh install that shows them", () => {
    expect(parsePrefs({ trayIcon: "white", autoCheckUpdates: false, notifiedUpdate: "1.5.0" })).toEqual({
      ...DEFAULTS,
      trayIcon: "white",
      autoCheckUpdates: false,
      notifiedUpdate: "1.5.0",
    });
  });

  it("reads a file from before update settings with them on", () => {
    expect(parsePrefs({ trayIcon: "white" })).toEqual({ ...DEFAULTS, trayIcon: "white" });
  });
});

describe("readPrefs and writePrefs", () => {
  it("defaults when there is no file", () => {
    expect(readPrefs(join(dir, "missing"))).toEqual(DEFAULTS);
  });

  it("round trips, creating the directory", () => {
    const nested = join(dir, "profile");
    const prefs = {
      trayIcon: "black",
      autoCheckUpdates: false,
      notifiedUpdate: "1.5.0",
      lastSeenVersion: "1.4.0",
      showReleaseNotes: false,
      insiders: true,
      cacheVersion: "1.4.0",
    } as const;
    writePrefs(nested, prefs);
    expect(readPrefs(nested)).toEqual(prefs);
    expect(readdirSync(nested)).toEqual(["prefs.json"]);
  });

  it("recovers from a corrupt file", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prefs.json"), "{ not json");
    expect(readPrefs(dir)).toEqual(DEFAULTS);
  });

  it("recovers from a file with an unknown value", () => {
    writeFileSync(join(dir, "prefs.json"), JSON.stringify({ trayIcon: "neon", autoCheckUpdates: null }));
    expect(readPrefs(dir)).toEqual(DEFAULTS);
  });
});
