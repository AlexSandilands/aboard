import { describe, expect, it } from "vitest";
import { SERVER_CHECKSUMS } from "./fleet/runnerInstall.ts";
import {
  isNewerVersion,
  isPrereleaseVersion,
  isReleaseVersion,
  newestServerRelease,
  parseGitHubReleases,
  parseServerReleases,
  RELEASE_SETTLES_MS,
  releaseNotesUrl,
  upcomingServerRelease,
} from "./releases.ts";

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

const entry = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  name: `Board ${tag}`,
  body: `## Highlights\n- Something in ${tag}\n## Details\n* PR`,
  draft: false,
  prerelease: false,
  published_at: "2026-11-20T10:00:00Z",
  html_url: `https://github.com/o/r/releases/tag/${tag}`,
  ...extra,
});

describe("parseGitHubReleases", () => {
  it("keeps published v<semver> releases, newest first, with the body split", () => {
    const releases = parseGitHubReleases([entry("v0.9.0"), entry("v0.10.0"), entry("v0.10.1")]);
    expect(releases?.map((r) => r.version)).toEqual(["0.10.1", "0.10.0", "0.9.0"]);
    expect(releases?.[0]).toEqual({
      version: "0.10.1",
      name: "Board v0.10.1",
      publishedAt: "2026-11-20T10:00:00Z",
      url: "https://github.com/o/r/releases/tag/v0.10.1",
      highlights: "- Something in v0.10.1",
      details: "* PR",
    });
  });

  it("drops drafts, prereleases, the pacman release and other tags", () => {
    const releases = parseGitHubReleases([
      entry("v1.0.0", { draft: true }),
      entry("v1.1.0", { prerelease: true }),
      entry("pacman"),
      entry("v1.2.0-beta.1"),
      entry("1.3.0"),
      entry("v0.0.0"),
      entry("v0.8.0"),
    ]);
    expect(releases?.map((r) => r.version)).toEqual(["0.8.0"]);
  });

  it("keeps Insiders pre-releases only when asked, in semver order", () => {
    const answer = [
      entry("v1.5.0-rc.2", { prerelease: true }),
      entry("v1.5.0-rc.10", { prerelease: true }),
      entry("v1.5.0"),
      entry("v1.4.0"),
      entry("v1.6.0-beta.1", { prerelease: true }),
      entry("v1.5.0-rc.0", { prerelease: true }),
      entry("v1.6.0-rc.1", { draft: true, prerelease: true }),
    ];
    expect(parseGitHubReleases(answer)?.map((r) => r.version)).toEqual(["1.5.0", "1.4.0"]);
    expect(parseGitHubReleases(answer, true)?.map((r) => r.version)).toEqual([
      "1.5.0",
      "1.5.0-rc.10",
      "1.5.0-rc.2",
      "1.4.0",
    ]);
  });

  it("treats an -rc tag as a pre-release even when GitHub doesn't mark it", () => {
    expect(parseGitHubReleases([entry("v1.5.0-rc.1"), entry("v1.4.0")])?.map((r) => r.version)).toEqual(["1.4.0"]);
  });

  it("skips entries of the wrong shape and names an unnamed release by its tag", () => {
    const releases = parseGitHubReleases([{ tag_name: 3 }, null, entry("v0.8.0", { name: null, body: null })]);
    expect(releases).toEqual([
      expect.objectContaining({ version: "0.8.0", name: "v0.8.0", highlights: "", details: "" }),
    ]);
  });

  it("is null for a response that isn't a list", () => {
    expect(parseGitHubReleases({ message: "API rate limit exceeded" })).toBeNull();
  });
});

describe("releaseNotesUrl", () => {
  it("points at the release, or the list", () => {
    const repo = { owner: "acme", repo: "board" };
    expect(releaseNotesUrl(repo, "1.5.0")).toBe("https://github.com/acme/board/releases/tag/v1.5.0");
    expect(releaseNotesUrl(repo, null)).toBe("https://github.com/acme/board/releases");
  });
});

describe("newestServerRelease", () => {
  const PUBLISHED = Date.parse("2026-11-20T10:00:00Z");
  const built = { assets: [{ name: "a.tar.gz" }, { name: SERVER_CHECKSUMS }] };
  const rc = { ...built, prerelease: true };
  const newest = (list: unknown, current: string, { prereleases = false, now = PUBLISHED + RELEASE_SETTLES_MS } = {}) =>
    newestServerRelease(parseServerReleases(list) ?? [], { current, prereleases, now });

  it("is the newest release past the running one", () => {
    const list = [entry("v1.5.0", built), entry("v1.10.0", built), entry("v1.6.0", built)];
    expect(newest(list, "1.5.0")).toEqual({
      version: "1.10.0",
      prerelease: false,
      url: "https://github.com/o/r/releases/tag/v1.10.0",
      publishedAt: "2026-11-20T10:00:00Z",
    });
    expect(newest(list, "1.10.0")).toBeNull();
    // Nothing goes back a version, and a build from source has none.
    expect(newest(list, "2.0.0")).toBeNull();
    expect(newest(list, "0.0.0")).toBeNull();
  });

  it("counts pre-releases only when asked, and moves one on to its release", () => {
    const list = [entry("v1.6.0-rc.2", rc), entry("v1.5.0", built)];
    expect(newest(list, "1.5.0")).toBeNull();
    expect(newest(list, "1.5.0", { prereleases: true })).toMatchObject({ version: "1.6.0-rc.2", prerelease: true });
    expect(newest([entry("v1.6.0", built), ...list], "1.6.0-rc.2", { prereleases: true })).toMatchObject({
      version: "1.6.0",
      prerelease: false,
    });
  });

  it("passes over a release that is still being built, for the one before it", () => {
    const later = new Date(PUBLISHED + 60_000).toISOString();
    const before = entry("v1.6.0", built);
    expect(newest([entry("v1.7.0", { assets: [{ name: "a.tar.gz" }] }), before], "1.5.0")?.version).toBe("1.6.0");
    expect(newest([entry("v1.7.0"), before], "1.5.0")?.version).toBe("1.6.0");
    expect(newest([entry("v1.7.0", { ...built, published_at: later }), before], "1.5.0")?.version).toBe("1.6.0");
    expect(newest([entry("v1.7.0", { ...built, published_at: null }), before], "1.5.0")?.version).toBe("1.6.0");
  });

  it("names the one that is too new, with when it can be installed", () => {
    const at = (ms: number) => ({ ...built, published_at: new Date(PUBLISHED + ms).toISOString() });
    const upcoming = (list: unknown, { now = PUBLISHED, current = "1.5.0", prereleases = false } = {}) =>
      upcomingServerRelease(parseServerReleases(list) ?? [], { current, prereleases, now });
    const list = [entry("v1.7.0", at(0)), entry("v1.6.0", at(-RELEASE_SETTLES_MS))];
    expect(upcoming(list)).toEqual({
      version: "1.7.0",
      prerelease: false,
      url: "https://github.com/o/r/releases/tag/v1.7.0",
      publishedAt: new Date(PUBLISHED).toISOString(),
      installableAt: new Date(PUBLISHED + RELEASE_SETTLES_MS).toISOString(),
    });
    // Either that or on offer, never both.
    expect(upcoming(list, { now: PUBLISHED + RELEASE_SETTLES_MS - 1 })?.version).toBe("1.7.0");
    expect(upcoming(list, { now: PUBLISHED + RELEASE_SETTLES_MS })).toBeNull();
    expect(upcoming(list, { current: "1.7.0" })).toBeNull();
    // An older one than what is on offer is no news.
    expect(upcoming([entry("v1.7.0", at(-RELEASE_SETTLES_MS)), entry("v1.6.0", at(0))])).toBeNull();
    // Without its server files nothing says when it can be.
    expect(upcoming([entry("v1.7.0", { ...at(0), assets: [] })])).toBeNull();
    expect(upcoming([entry("v1.7.0", { ...built, published_at: "soon" })])).toBeNull();
    const pre = [entry("v1.7.0-rc.1", { ...at(0), prerelease: true })];
    expect(upcoming(pre)).toBeNull();
    expect(upcoming(pre, { prereleases: true })?.version).toBe("1.7.0-rc.1");
  });

  it("is null for an answer that isn't a list", () => {
    expect(parseServerReleases({ message: "API rate limit exceeded" })).toBeNull();
  });
});
