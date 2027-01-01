import { EventEmitter } from "node:events";
import type { DesktopUpdateState } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialUpdateState } from "./shell.logic.ts";

/** Stands in for electron-updater's NsisUpdater / AppImageUpdater: tests drive it by emitting its events. */
class FakeEngine extends EventEmitter {
  static last: FakeEngine | null = null;
  autoDownload = false;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  allowDowngrade = true;
  logger: unknown = null;
  checks = 0;
  feeds: unknown[] = [];
  /** What quitAndInstall does: nothing (the app quits), or report a failure the way install() does. */
  installFails: Error | null = null;
  installed = false;
  constructor() {
    super();
    FakeEngine.last = this;
  }
  setFeedURL(options: unknown) {
    this.feeds.push(options);
  }
  async checkForUpdates() {
    this.checks++;
  }
  quitAndInstall() {
    if (this.installFails) this.emit("error", this.installFails);
    else this.installed = true;
  }
}

vi.mock("electron-updater", () => ({ default: { NsisUpdater: FakeEngine, AppImageUpdater: FakeEngine } }));

const { Updater } = await import("./updater.ts");

const repo = { owner: "acme", repo: "board" };
const selfUpdate = initialUpdateState({ mode: "self-update", reason: null }, "1.4.2", true, null);
const noticeOnly = initialUpdateState({ mode: "notice-only", reason: null }, "1.4.2", true, "download");

function make(
  initial: DesktopUpdateState,
  fetch: typeof globalThis.fetch = vi.fn<typeof globalThis.fetch>(),
  platform: NodeJS.Platform = "linux",
) {
  const changes: DesktopUpdateState[] = [];
  const updater = new Updater({ initial, repo, fetch, onChange: (s) => changes.push(s), noticeFeed: null, platform });
  return { updater, changes };
}

/** GitHub's list of releases, as `listReleases` returns it. */
const listed = (...tags: string[]) =>
  vi.fn<(r: typeof repo) => Promise<unknown>>(async () =>
    tags.map((tag) => ({
      tag_name: tag,
      name: null,
      body: null,
      draft: false,
      prerelease: tag.includes("-"),
      published_at: null,
      html_url: `https://github.com/acme/board/releases/tag/${tag}`,
    })),
  );

function makeInsiders(
  initial: DesktopUpdateState,
  listReleases: (r: typeof repo) => Promise<unknown>,
  fetch: typeof globalThis.fetch = vi.fn<typeof globalThis.fetch>(),
  platform: NodeJS.Platform = "linux",
) {
  return new Updater({
    initial,
    repo,
    feedRepo: repo,
    listReleases,
    fetch,
    onChange: () => {},
    noticeFeed: null,
    platform,
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const feed = (body: string, status = 200) => vi.fn<typeof globalThis.fetch>(async () => new Response(body, { status }));

beforeEach(() => {
  FakeEngine.last = null;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Updater, self-update", () => {
  it("sets the engine up to download by itself and never install on quit", () => {
    make(selfUpdate);
    expect(FakeEngine.last).toMatchObject({
      autoDownload: true,
      autoInstallOnAppQuit: false,
      allowPrerelease: false,
      allowDowngrade: false,
    });
  });

  it("follows the engine's events to ready", () => {
    const { updater } = make(selfUpdate);
    const engine = FakeEngine.last!;
    engine.emit("checking-for-update");
    engine.emit("update-available", { version: "1.5.0" });
    engine.emit("download-progress", { percent: 55.5 });
    expect(updater.state).toMatchObject({ status: "downloading", percent: 55 });
    engine.emit("update-downloaded", { version: "1.5.0" });
    expect(updater.state).toMatchObject({ status: "ready", version: "1.5.0" });
  });

  it("checks after 15 seconds and then hourly, only while auto-check is on", async () => {
    vi.useFakeTimers();
    const { updater } = make(selfUpdate);
    updater.start();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(FakeEngine.last!.checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeEngine.last!.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(FakeEngine.last!.checks).toBe(2);
    updater.setAutoCheck(false);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(FakeEngine.last!.checks).toBe(2);
    updater.check(); // Check now still works.
    expect(FakeEngine.last!.checks).toBe(3);
    updater.stop();
  });

  describe("install", () => {
    function ready() {
      const made = make(selfUpdate);
      FakeEngine.last!.emit("update-downloaded", { version: "1.5.0" });
      return made;
    }

    it("stops the server first, then installs, without recovering", async () => {
      const { updater } = ready();
      const order: string[] = [];
      const prepare = vi.fn<() => Promise<void>>(async () => {
        order.push("prepare");
        expect(updater.state.status).toBe("installing");
      });
      const recover = vi.fn<() => Promise<void>>(async () => {});
      await updater.install(prepare, recover);
      expect(order).toEqual(["prepare"]);
      expect(FakeEngine.last!.installed).toBe(true);
      expect(recover).not.toHaveBeenCalled();
    });

    it("brings the server back and keeps the update ready when the installer can't start", async () => {
      const { updater } = ready();
      FakeEngine.last!.installFails = new Error("spawn EACCES");
      const recover = vi.fn<() => Promise<void>>(async () => {});
      await updater.install(async () => {}, recover);
      expect(recover).toHaveBeenCalledOnce();
      expect(updater.state).toMatchObject({ status: "ready", error: "spawn EACCES" });
    });

    it("recovers when stopping the server fails, and never installs", async () => {
      const { updater } = ready();
      const recover = vi.fn<() => Promise<void>>(async () => {});
      await updater.install(async () => {
        throw new Error("server did not stop");
      }, recover);
      expect(FakeEngine.last!.installed).toBe(false);
      expect(recover).toHaveBeenCalledOnce();
      expect(updater.state).toMatchObject({ status: "ready", error: "server did not stop" });
    });
  });
});

describe("Updater, Insiders", () => {
  it("leaves the engine on app-update.yml's feed while it's off", async () => {
    const releases = listed("v1.5.0-rc.1", "v1.4.2");
    const updater = makeInsiders(selfUpdate, releases);
    updater.check();
    await settle();
    expect(releases).not.toHaveBeenCalled();
    expect(FakeEngine.last!.feeds).toEqual([]);
    expect(FakeEngine.last!.checks).toBe(1);
  });

  it("points the engine at the newest release's folder, pre-releases included, then back", async () => {
    const updater = makeInsiders(selfUpdate, listed("v1.4.2", "v1.5.0-rc.2", "v1.5.0-rc.10"));
    const engine = FakeEngine.last!;
    updater.setInsiders(true);
    await settle();
    expect(updater.state.insiders).toBe(true);
    expect(engine.feeds).toEqual([
      {
        provider: "generic",
        url: "https://github.com/acme/board/releases/download/v1.5.0-rc.10",
        useMultipleRangeRequest: false,
      },
    ]);
    expect(engine.checks).toBe(1);
    updater.setInsiders(false);
    await settle();
    expect(engine.feeds[1]).toEqual({ provider: "github", owner: "acme", repo: "board", releaseType: "release" });
    expect(engine.checks).toBe(2);
    // Off and already on GitHub's feed: nothing to point again.
    updater.check();
    await settle();
    expect(engine.feeds).toHaveLength(2);
  });
});

describe("Updater, notice-only", () => {
  it("builds no engine and reports a newer version from the feed", async () => {
    const fetch = feed("version: 1.5.0\nfiles: []\n");
    const { updater } = make(noticeOnly, fetch);
    expect(FakeEngine.last).toBeNull();
    updater.check();
    await settle();
    expect(fetch).toHaveBeenCalledWith(
      "https://github.com/acme/board/releases/latest/download/latest-linux.yml",
      expect.anything(),
    );
    expect(updater.state).toMatchObject({ status: "available", version: "1.5.0" });
  });

  it("reads a Mac's own feed, which is there once the Mac's files are, and links to the version", async () => {
    const fetch = feed("version: 1.5.0\n");
    const { updater } = make(noticeOnly, fetch, "darwin");
    updater.check();
    await settle();
    const releases = "https://github.com/acme/board/releases";
    expect(fetch).toHaveBeenCalledWith(`${releases}/latest/download/latest-mac.yml`, expect.anything());
    expect(updater.state).toMatchObject({ status: "available", version: "1.5.0" });
    expect(updater.releaseNotesUrl()).toBe(`${releases}/tag/v1.5.0`);
    const insiders = feed("version: 1.5.0-rc.1\n");
    makeInsiders({ ...noticeOnly, insiders: true }, listed("v1.5.0-rc.1", "v1.4.2"), insiders, "darwin").check();
    await settle();
    expect(insiders).toHaveBeenCalledWith(`${releases}/download/v1.5.0-rc.1/latest-mac.yml`, expect.anything());
  });
});
