import { describe, expect, it } from "vitest";
import { INSIDERS_PACKAGE_TYPE } from "@repo/contracts";
import {
  appUpdateRepo,
  describeUpdateError,
  feedVersion,
  initialUpdateState,
  insidersChoice,
  isNewerVersion,
  isPrereleaseVersion,
  isReleaseVersion,
  latestFeedUrl,
  noticeFeedUrl,
  noticeVia,
  reduceUpdate,
  releaseDownloadUrl,
  releaseNotesUrl,
  updateMenuItem,
  updateMode,
  updateNotification,
  type UpdateEnvironment,
} from "./shell.logic.ts";

const env: UpdateEnvironment = {
  packaged: true,
  sandbox: false,
  platform: "win32",
  appImage: undefined,
  version: "1.4.2",
};

describe("versions", () => {
  it("compares each part numerically, not as text", () => {
    expect(isNewerVersion("1.10.0", "1.9.0")).toBe(true);
    expect(isNewerVersion("1.9.0", "1.10.0")).toBe(false);
    expect(isNewerVersion("2.0.0", "1.99.99")).toBe(true);
    expect(isNewerVersion("1.4.3", "1.4.2")).toBe(true);
    expect(isNewerVersion("1.4.2", "1.4.2")).toBe(false);
  });

  it("never offers anything to, or from, a non-release version", () => {
    expect(isNewerVersion("1.4.2", "0.0.0")).toBe(false);
    expect(isNewerVersion("1.4", "1.3.0")).toBe(false);
    expect(isReleaseVersion("0.0.0")).toBe(false);
    expect(isReleaseVersion("01.4.2")).toBe(false);
    expect(isReleaseVersion("0.1.0")).toBe(true);
    expect(isReleaseVersion("1.4.2")).toBe(true);
  });

  it("orders Insiders pre-releases as semver does: rc numbers numerically, all before their release", () => {
    const order = ["1.4.2", "1.5.0-rc.1", "1.5.0-rc.2", "1.5.0-rc.10", "1.5.0", "1.5.1-rc.1"];
    for (let i = 0; i < order.length; i++) {
      for (let j = 0; j < order.length; j++) {
        expect(isNewerVersion(order[i]!, order[j]!)).toBe(i > j);
      }
    }
  });

  it("takes -rc.N and nothing else as a pre-release", () => {
    expect(isReleaseVersion("1.5.0-rc.1")).toBe(true);
    expect(isPrereleaseVersion("1.5.0-rc.1")).toBe(true);
    expect(isPrereleaseVersion("1.5.0")).toBe(false);
    for (const version of ["1.5.0-rc.0", "1.5.0-rc.01", "1.5.0-beta.1", "1.5.0-rc", "0.0.0-rc.1"]) {
      expect(isReleaseVersion(version)).toBe(false);
      expect(isPrereleaseVersion(version)).toBe(false);
    }
  });
});

describe("updateMode", () => {
  it("self-updates the Windows installer and the AppImage", () => {
    expect(updateMode(env)).toEqual({ mode: "self-update", reason: null });
    expect(updateMode({ ...env, platform: "linux", appImage: "/home/me/Aboard.AppImage" }).mode).toBe("self-update");
  });

  it("only gives notice on other Linux installs", () => {
    expect(updateMode({ ...env, platform: "linux" }).mode).toBe("notice-only");
    expect(updateMode({ ...env, platform: "linux", appImage: "" }).mode).toBe("notice-only");
  });

  it("is off in dev, the sandbox, source builds and elsewhere, saying why", () => {
    expect(updateMode({ ...env, packaged: false })).toEqual({ mode: "disabled", reason: "dev builds" });
    expect(updateMode({ ...env, packaged: false, sandbox: true })).toEqual({ mode: "disabled", reason: "the sandbox" });
    expect(updateMode({ ...env, version: "0.0.0" })).toEqual({ mode: "disabled", reason: "builds from source" });
    expect(updateMode({ ...env, version: "1.5.0-rc.1" }).mode).toBe("self-update");
    expect(updateMode({ ...env, platform: "darwin" })).toEqual({ mode: "disabled", reason: "this platform" });
  });
});

describe("noticeVia", () => {
  it("is pacman only for the Arch packages", () => {
    expect(noticeVia(null, true)).toBe("pacman");
    expect(noticeVia("deb", true)).toBe("download");
    expect(noticeVia("rpm", false)).toBe("download");
    expect(noticeVia(null, false)).toBe("download");
    expect(noticeVia(INSIDERS_PACKAGE_TYPE, true)).toBe("pacman");
    expect(noticeVia(INSIDERS_PACKAGE_TYPE, false)).toBe("download");
  });
});

describe("insidersChoice", () => {
  it("is the user's switch off pacman", () => {
    expect(insidersChoice("download", "deb", true)).toEqual({ insiders: true, from: "setting" });
    expect(insidersChoice(null, null, false)).toEqual({ insiders: false, from: "setting" });
  });

  it("is the package's on pacman, whatever the switch says", () => {
    expect(insidersChoice("pacman", null, true)).toEqual({ insiders: false, from: "package" });
    expect(insidersChoice("pacman", INSIDERS_PACKAGE_TYPE, false)).toEqual({ insiders: true, from: "package" });
  });
});

describe("reduceUpdate", () => {
  const self = initialUpdateState({ mode: "self-update", reason: null }, "1.4.2", true, null);
  const notice = initialUpdateState({ mode: "notice-only", reason: null }, "1.4.2", true, "pacman");

  it("goes check, download, ready", () => {
    let s = reduceUpdate(self, { type: "checking" });
    expect(s.status).toBe("checking");
    s = reduceUpdate(s, { type: "found", version: "1.5.0", at: 5 });
    expect(s).toMatchObject({ status: "downloading", version: "1.5.0", percent: 0, checkedAt: 5 });
    s = reduceUpdate(s, { type: "progress", percent: 42.7 });
    expect(s.percent).toBe(42);
    s = reduceUpdate(s, { type: "downloaded", version: "1.5.0" });
    expect(s).toMatchObject({ status: "ready", percent: null });
  });

  it("marks a notice-only find as available, and keeps it through a failed check", () => {
    let s = reduceUpdate(notice, { type: "found", version: "1.5.0", at: 1 });
    expect(s).toMatchObject({ status: "available", version: "1.5.0", noticeVia: "pacman" });
    // The hourly re-check: checking, then failing, keeps the version on show.
    s = reduceUpdate(s, { type: "checking" });
    expect(s).toMatchObject({ status: "available", version: "1.5.0" });
    s = reduceUpdate(s, { type: "error", message: "offline", at: 2 });
    expect(s).toMatchObject({ status: "available", version: "1.5.0" });
    // A newer one replaces it.
    s = reduceUpdate(s, { type: "found", version: "1.6.0", at: 3 });
    expect(s.version).toBe("1.6.0");
  });

  it("keeps a ready update through later checks and errors", () => {
    const ready = reduceUpdate(self, { type: "downloaded", version: "1.5.0" });
    expect(reduceUpdate(ready, { type: "checking" })).toBe(ready);
    expect(reduceUpdate(ready, { type: "up-to-date", at: 1 })).toBe(ready);
    expect(reduceUpdate(ready, { type: "error", message: "x", at: 1 })).toBe(ready);
  });

  it("reports a failed check quietly as an error", () => {
    const s = reduceUpdate(reduceUpdate(self, { type: "checking" }), { type: "error", message: "nope", at: 9 });
    expect(s).toMatchObject({ status: "error", error: "nope", checkedAt: 9 });
    expect(reduceUpdate(s, { type: "checking" })).toMatchObject({ status: "checking", error: null });
  });

  it("goes back to ready with the error when an install fails", () => {
    const ready = reduceUpdate(self, { type: "downloaded", version: "1.5.0" });
    const installing = reduceUpdate(ready, { type: "installing" });
    expect(installing.status).toBe("installing");
    expect(reduceUpdate(installing, { type: "install-failed", message: "denied" })).toMatchObject({
      status: "ready",
      error: "denied",
    });
    // Installing only starts from ready.
    expect(reduceUpdate(self, { type: "installing" })).toBe(self);
  });

  it("drops a pre-release found or downloaded with Insiders off", () => {
    expect(reduceUpdate(self, { type: "found", version: "1.5.0-rc.1", at: 1 })).toBe(self);
    expect(reduceUpdate(self, { type: "downloaded", version: "1.5.0-rc.1" })).toBe(self);
    const on = reduceUpdate(self, { type: "insiders", enabled: true });
    expect(reduceUpdate(on, { type: "found", version: "1.5.0-rc.1", at: 1 })).toMatchObject({
      status: "downloading",
      version: "1.5.0-rc.1",
    });
  });

  it("takes back a pre-release on offer when Insiders is turned off, and keeps a release", () => {
    const on = reduceUpdate(self, { type: "insiders", enabled: true });
    for (const s of [
      reduceUpdate(on, { type: "found", version: "1.5.0-rc.1", at: 1 }),
      reduceUpdate(on, { type: "downloaded", version: "1.5.0-rc.1" }),
      reduceUpdate(reduceUpdate(notice, { type: "insiders", enabled: true }), {
        type: "found",
        version: "1.5.0-rc.1",
        at: 1,
      }),
    ]) {
      expect(reduceUpdate(s, { type: "insiders", enabled: false })).toMatchObject({
        insiders: false,
        status: "idle",
        version: null,
        percent: null,
      });
    }
    const release = reduceUpdate(on, { type: "downloaded", version: "1.5.0" });
    expect(reduceUpdate(release, { type: "insiders", enabled: false })).toMatchObject({
      insiders: false,
      status: "ready",
      version: "1.5.0",
    });
  });

  it("starts with the Insiders choice it's given", () => {
    expect(self).toMatchObject({ insiders: false, insidersFrom: "setting" });
    const pkg = initialUpdateState({ mode: "notice-only", reason: null }, "1.5.0-rc.1", true, "pacman", {
      insiders: true,
      from: "package",
    });
    expect(pkg).toMatchObject({ insiders: true, insidersFrom: "package" });
  });

  it("ignores progress outside a download, and switches auto-check", () => {
    expect(reduceUpdate(self, { type: "progress", percent: 50 })).toBe(self);
    expect(reduceUpdate(self, { type: "auto-check", enabled: false }).autoCheck).toBe(false);
  });
});

describe("describeUpdateError", () => {
  it("turns network failures and a missing feed into one quiet sentence", () => {
    for (const message of [
      "HttpError: 404 \n Not Found",
      "net::ERR_INTERNET_DISCONNECTED",
      "getaddrinfo ENOTFOUND github.com",
      "fetch failed",
    ]) {
      expect(describeUpdateError(new Error(message))).toMatch(/Couldn't reach GitHub/);
    }
  });

  it("keeps the first line of anything else, cut short", () => {
    expect(describeUpdateError(new Error("\nsha512 checksum mismatch\nstack"))).toBe("sha512 checksum mismatch");
    expect(describeUpdateError("x".repeat(300))).toHaveLength(200);
  });
});

describe("feed and release URLs", () => {
  const repo = { owner: "acme", repo: "board" };

  it("reads the version from a feed", () => {
    expect(feedVersion("version: 1.5.0\nfiles:\n  - url: a\n")).toBe("1.5.0");
    expect(feedVersion("version: '1.5.0'\n")).toBe("1.5.0");
    expect(feedVersion("files: []\n")).toBeNull();
  });

  it("points at the release, or the list", () => {
    expect(releaseNotesUrl(repo, "1.5.0")).toBe("https://github.com/acme/board/releases/tag/v1.5.0");
    expect(releaseNotesUrl(repo, null)).toBe("https://github.com/acme/board/releases");
    expect(latestFeedUrl(repo)).toBe("https://github.com/acme/board/releases/latest/download/latest-linux.yml");
    expect(releaseDownloadUrl(repo, "1.5.0-rc.1")).toBe("https://github.com/acme/board/releases/download/v1.5.0-rc.1");
  });
});

describe("updateMenuItem and updateNotification", () => {
  const base = initialUpdateState({ mode: "self-update", reason: null }, "1.4.2", true, null);

  it("follows the state", () => {
    expect(updateMenuItem(base)).toEqual({ label: "Check for updates", icon: "search", action: "check" });
    expect(updateMenuItem({ ...base, status: "checking" }).action).toBeNull();
    expect(updateMenuItem({ ...base, status: "downloading", version: "1.5.0", percent: 42 }).label).toBe(
      "Downloading v1.5.0… 42%",
    );
    expect(updateMenuItem({ ...base, status: "ready", version: "1.5.0" })).toEqual({
      label: "Restart to update to v1.5.0",
      icon: "rocket",
      action: "install",
    });
    expect(updateMenuItem({ ...base, status: "available", version: "1.5.0" }).action).toBe("notes");
    expect(updateMenuItem({ ...base, status: "error" }).action).toBe("check");
  });

  it("is off, saying why, when updates are", () => {
    const off = initialUpdateState({ mode: "disabled", reason: "dev builds" }, "0.0.0", true, null);
    expect(updateMenuItem(off)).toEqual({ label: "Updates off in dev builds", icon: "search", action: null });
  });

  it("notifies only for ready and available", () => {
    expect(updateNotification(base)).toBeNull();
    expect(updateNotification({ ...base, status: "ready", version: "1.5.0" })?.title).toMatch(/v1\.5\.0 is ready/);
    expect(updateNotification({ ...base, status: "available", version: "1.5.0", noticeVia: "pacman" })?.body).toMatch(
      /pacman -Syu/,
    );
  });
});

describe("noticeFeedUrl", () => {
  it("follows app-update.yml's provider", () => {
    expect(noticeFeedUrl("owner: acme\nrepo: board\nprovider: github\nreleaseType: release\n")).toBe(
      "https://github.com/acme/board/releases/latest/download/latest-linux.yml",
    );
    expect(noticeFeedUrl("provider: generic\nurl: http://127.0.0.1:47123/\n")).toBe(
      "http://127.0.0.1:47123/latest-linux.yml",
    );
  });

  it("is null without a usable file", () => {
    expect(noticeFeedUrl(null)).toBeNull();
    expect(noticeFeedUrl("provider: github\n")).toBeNull();
    expect(noticeFeedUrl("provider: generic\nurl: file:///etc\n")).toBeNull();
    expect(noticeFeedUrl("provider: s3\nbucket: x\n")).toBeNull();
  });
});

describe("appUpdateRepo", () => {
  const fallback = { owner: "brand", repo: "app" };

  it("reads a github provider's repo, falling back without a file", () => {
    expect(appUpdateRepo("owner: acme\nrepo: board\nprovider: github\n", fallback)).toEqual({
      owner: "acme",
      repo: "board",
    });
    expect(appUpdateRepo(null, fallback)).toBe(fallback);
  });

  it("is null for a generic feed or a file naming no repo", () => {
    expect(appUpdateRepo("provider: generic\nurl: http://127.0.0.1:47123/\n", fallback)).toBeNull();
    expect(appUpdateRepo("provider: github\nowner: acme\n", fallback)).toBeNull();
  });
});
