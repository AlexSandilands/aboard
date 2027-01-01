import { describe, expect, it } from "vitest";
import {
  appUpdateRepo,
  feedVersion,
  initialUpdateState,
  latestFeedUrl,
  reduceUpdate,
  releaseDownloadUrl,
  updateMode,
  type UpdateEnvironment,
} from "./shell.logic.ts";

const env: UpdateEnvironment = {
  packaged: true,
  sandbox: false,
  platform: "win32",
  appImage: undefined,
  version: "1.4.2",
};

describe("updateMode", () => {
  it("self-updates the Windows installer and the AppImage", () => {
    expect(updateMode(env)).toEqual({ mode: "self-update", reason: null });
    expect(updateMode({ ...env, platform: "linux", appImage: "/home/me/Aboard.AppImage" }).mode).toBe("self-update");
  });

  it("only gives notice on other Linux installs and on a Mac", () => {
    expect(updateMode({ ...env, platform: "darwin" })).toEqual({ mode: "notice-only", reason: null });
    expect(updateMode({ ...env, platform: "linux" }).mode).toBe("notice-only");
    expect(updateMode({ ...env, platform: "linux", appImage: "" }).mode).toBe("notice-only");
  });
});

describe("reduceUpdate", () => {
  const self = initialUpdateState({ mode: "self-update", reason: null }, "1.4.2", true, null);

  it("drops a pre-release found or downloaded with Insiders off", () => {
    expect(reduceUpdate(self, { type: "found", version: "1.5.0-rc.1", at: 1 })).toBe(self);
    expect(reduceUpdate(self, { type: "downloaded", version: "1.5.0-rc.1" })).toBe(self);
    const on = reduceUpdate(self, { type: "insiders", enabled: true });
    expect(reduceUpdate(on, { type: "found", version: "1.5.0-rc.1", at: 1 })).toMatchObject({
      status: "downloading",
      version: "1.5.0-rc.1",
    });
  });
});

describe("feed and release URLs", () => {
  const repo = { owner: "acme", repo: "board" };

  it("reads the version from a feed", () => {
    expect(feedVersion("version: 1.5.0\nfiles:\n  - url: a\n")).toBe("1.5.0");
    expect(feedVersion("version: '1.5.0'\n")).toBe("1.5.0");
    expect(feedVersion("files: []\n")).toBeNull();
  });

  it("points at the feed and a release's files", () => {
    const latest = "https://github.com/acme/board/releases/latest/download";
    expect(latestFeedUrl(repo, "linux")).toBe(`${latest}/latest-linux.yml`);
    expect(latestFeedUrl(repo, "darwin")).toBe(`${latest}/latest-mac.yml`);
    expect(releaseDownloadUrl(repo, "1.5.0-rc.1")).toBe("https://github.com/acme/board/releases/download/v1.5.0-rc.1");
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
});
