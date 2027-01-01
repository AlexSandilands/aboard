import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DesktopPrefs, readPrefs, writePrefs } from "./desktopPrefs.ts";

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

describe("readPrefs and writePrefs", () => {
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
