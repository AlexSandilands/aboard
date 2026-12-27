import { describe, expect, it } from "vitest";
import { dismissedPrefs, pendingWhatsNew } from "./shell.logic.ts";

describe("pendingWhatsNew", () => {
  const prefs = (lastSeenVersion: string | null, showReleaseNotes = true) => ({ lastSeenVersion, showReleaseNotes });

  it("shows the releases since the last seen version after an update", () => {
    expect(pendingWhatsNew(prefs("0.11.0"), "0.13.0", "self-update")).toEqual({ since: "0.11.0", record: false });
    expect(pendingWhatsNew(prefs("0.11.0"), "0.13.0", "notice-only")).toEqual({ since: "0.11.0", record: false });
  });

  it("records a fresh install's version and shows nothing", () => {
    expect(pendingWhatsNew(prefs(null), "0.13.0", "self-update")).toEqual({ since: null, record: true });
  });

  it("does nothing on the version already seen", () => {
    expect(pendingWhatsNew(prefs("0.13.0"), "0.13.0", "self-update")).toEqual({ since: null, record: false });
  });

  it("records without showing when the notes are off, or after a downgrade", () => {
    expect(pendingWhatsNew(prefs("0.11.0", false), "0.13.0", "self-update")).toEqual({ since: null, record: true });
    expect(pendingWhatsNew(prefs("0.14.0"), "0.13.0", "self-update")).toEqual({ since: null, record: true });
  });

  it("never shows or records in a build whose updates are off", () => {
    expect(pendingWhatsNew(prefs("0.11.0"), "0.13.0", "disabled")).toEqual({ since: null, record: false });
    expect(pendingWhatsNew(prefs(null), "0.0.0", "self-update")).toEqual({ since: null, record: false });
  });
});

describe("dismissedPrefs", () => {
  const prefs = { trayIcon: "colour", lastSeenVersion: "0.11.0", showReleaseNotes: true };

  it("records the running version as seen, keeping the other prefs", () => {
    expect(dismissedPrefs(prefs, "0.13.0", "self-update", false)).toEqual({ ...prefs, lastSeenVersion: "0.13.0" });
  });

  it("also turns the notes off with Don't show after updates", () => {
    expect(dismissedPrefs(prefs, "0.13.0", "notice-only", true)).toEqual({
      ...prefs,
      lastSeenVersion: "0.13.0",
      showReleaseNotes: false,
    });
  });

  it("keeps no version in a build whose updates are off, but still takes the opt-out", () => {
    expect(dismissedPrefs(prefs, "0.0.0", "disabled", false)).toBeNull();
    expect(dismissedPrefs(prefs, "0.0.0", "disabled", true)).toEqual({ ...prefs, showReleaseNotes: false });
  });

  it("is null when nothing changes", () => {
    expect(dismissedPrefs({ ...prefs, lastSeenVersion: "0.13.0" }, "0.13.0", "self-update", false)).toBeNull();
  });
});
