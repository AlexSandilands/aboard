import { describe, expect, it } from "vitest";
import { SERVER_CHECKSUMS } from "./fleet/runnerInstall.ts";
import { isNewerVersion, newestServerRelease, parseServerReleases, upcomingServerRelease } from "./releases.ts";

describe("versions", () => {
  it("orders Insiders pre-releases as semver does: rc numbers numerically, all before their release", () => {
    const order = ["1.4.2", "1.5.0-rc.1", "1.5.0-rc.2", "1.5.0-rc.10", "1.5.0", "1.5.1-rc.1"];
    for (let i = 0; i < order.length; i++) {
      for (let j = 0; j < order.length; j++) {
        expect(isNewerVersion(order[i]!, order[j]!)).toBe(i > j);
      }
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

describe("newestServerRelease", () => {
  const built = { assets: [{ name: "a.tar.gz" }, { name: SERVER_CHECKSUMS }] };
  const rc = { ...built, prerelease: true };
  const newest = (list: unknown, current: string, { prereleases = false } = {}) =>
    newestServerRelease(parseServerReleases(list) ?? [], { current, prereleases });
  const upcoming = (list: unknown, current: string, { prereleases = false } = {}) =>
    upcomingServerRelease(parseServerReleases(list) ?? [], { current, prereleases })?.version;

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
    // Its tag says so, whatever GitHub was told: a board that took one couldn't go back over its migrations.
    expect(newest([entry("v1.6.0-rc.2", built)], "1.5.0")).toBeNull();
    const never = [entry("v1.8.0", { ...built, draft: true }), entry("v1.7.0-beta.1", rc), entry("pacman", built)];
    expect(newest(never, "1.5.0", { prereleases: true })).toBeNull();
  });

  it("passes over a release that is still being built, for the one before it, and names it", () => {
    const building = { assets: [{ name: "a.tar.gz" }] };
    const before = entry("v1.6.0", built);
    expect(newest([entry("v1.7.0", building), before], "1.5.0")?.version).toBe("1.6.0");
    expect(upcoming([entry("v1.7.0", building), before], "1.5.0")).toBe("1.7.0");
    expect(newest([entry("v1.7.0"), before], "1.5.0")?.version).toBe("1.6.0");
    expect(newest([entry("v1.7.0", { ...built, published_at: null }), before], "1.5.0")?.version).toBe("1.6.0");
    // Only one past what is offered, and a pre-release only when asked.
    expect(upcoming([entry("v1.7.0", built), entry("v1.6.0", building)], "1.5.0")).toBeUndefined();
    const next = [entry("v1.7.0-rc.1", { ...building, prerelease: true }), before];
    expect(upcoming(next, "1.5.0")).toBeUndefined();
    expect(upcoming(next, "1.5.0", { prereleases: true })).toBe("1.7.0-rc.1");
  });
});
