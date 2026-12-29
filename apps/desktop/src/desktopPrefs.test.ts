import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DesktopPrefs, parsePrefs, readPrefs, writePrefs } from "./desktopPrefs.ts";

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
  spellCheckLanguages: null,
  setup: null,
  cortexUrl: null,
  shown: { board: null },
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

  it("reads a file from before release notes as a fresh install that shows them", () => {
    expect(parsePrefs({ trayIcon: "white", autoCheckUpdates: false, notifiedUpdate: "1.5.0" })).toEqual({
      ...DEFAULTS,
      trayIcon: "white",
      autoCheckUpdates: false,
      notifiedUpdate: "1.5.0",
    });
  });
});

describe("readPrefs and writePrefs", () => {
  it("defaults when there is no file", () => {
    expect(readPrefs(join(dir, "missing"))).toEqual(DEFAULTS);
  });

  it("round trips, creating the directory", () => {
    const nested = join(dir, "profile");
    const prefs: DesktopPrefs = {
      trayIcon: "black",
      autoCheckUpdates: false,
      notifiedUpdate: "1.5.0",
      lastSeenVersion: "1.4.0",
      showReleaseNotes: false,
      insiders: true,
      cacheVersion: "1.4.0",
      spellCheckLanguages: ["de", "en-GB"],
      setup: "elsewhere",
      cortexUrl: "https://cortex.example.com",
      shown: { board: "k3f9x2ab" },
    };
    writePrefs(nested, prefs);
    expect(readPrefs(nested)).toEqual(prefs);
    expect(readdirSync(nested)).toEqual(["prefs.json"]);
  });

  it("recovers from a corrupt file", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prefs.json"), "{ not json");
    expect(readPrefs(dir)).toEqual(DEFAULTS);
  });
});

describe("the Cortex address and the board shown", () => {
  it("keeps a Cortex address only as the app saves it", () => {
    expect(parsePrefs({ cortexUrl: "https://cortex.example.com" }).cortexUrl).toBe("https://cortex.example.com");
    expect(parsePrefs({ cortexUrl: "http://127.0.0.1:4319" }).cortexUrl).toBe("http://127.0.0.1:4319");
    for (const cortexUrl of ["cortex.example.com", "https://cortex.example.com/", "http://cortex.example.com", 3]) {
      expect(parsePrefs({ cortexUrl }).cortexUrl).toBeNull();
    }
  });

  it("keeps the board of Cortex's last shown", () => {
    const cortexUrl = "https://cortex.example.com";
    expect(parsePrefs({ cortexUrl, shown: { board: "k3f9x2ab" } }).shown).toEqual({ board: "k3f9x2ab" });
    // Older versions also kept the server; Cortex's is the one there is.
    expect(parsePrefs({ cortexUrl, shown: { server: "cortex", board: "k3f9x2ab" } }).shown).toEqual({
      board: "k3f9x2ab",
    });
  });

  it("shows Cortex's default board when the choice can't be followed", () => {
    // A board of this computer's, which an older version showed, isn't one of Cortex's.
    expect(parsePrefs({ shown: { server: "local", board: "k3f9x2ab" } }).shown).toEqual({ board: null });
    expect(parsePrefs({ shown: { board: "../../etc" } }).shown).toEqual({ board: null });
    expect(parsePrefs({ shown: "cortex" }).shown).toEqual({ board: null });
  });

  it("keeps where the server runs", () => {
    for (const setup of ["this-computer", "elsewhere"]) expect(parsePrefs({ setup }).setup).toBe(setup);
  });

  it("reads an older version's board setup, or any it doesn't know, as no choice, so the first run shows", () => {
    const cortexUrl = "https://cortex.example.com";
    const old = parsePrefs({ setup: "board", cortexUrl, shown: { server: "local", board: "k3f9x2ab" } });
    expect(old.setup).toBeNull();
    expect(old.shown).toEqual({ board: null });
    for (const setup of ["cloud", 3, null, ""]) expect(parsePrefs({ setup }).setup).toBeNull();
  });

  it("writes and reads them back", () => {
    const prefs = parsePrefs({ cortexUrl: "https://cortex.example.com", shown: { board: null } });
    writePrefs(dir, prefs);
    expect(readPrefs(dir)).toEqual(prefs);
  });
});
