import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { isPrerelease, pacmanVersion, prereleaseMismatch, releaseVersion } from "./release-version.ts";

describe("releaseVersion", () => {
  it("takes vMAJOR.MINOR.PATCH and drops the v", () => {
    expect(releaseVersion("v1.0.0")).toBe("1.0.0");
    expect(releaseVersion("v0.3.12")).toBe("0.3.12");
    expect(releaseVersion("v10.0.0")).toBe("10.0.0");
    expect(releaseVersion("v1.20.300")).toBe("1.20.300");
  });

  it("takes an Insiders pre-release, -rc.N", () => {
    expect(releaseVersion("v1.5.0-rc.1")).toBe("1.5.0-rc.1");
    expect(releaseVersion("v1.5.0-rc.12")).toBe("1.5.0-rc.12");
  });

  it.each([
    "",
    "pacman",
    "1.0.0",
    "V1.0.0",
    "v1",
    "v1.0",
    "v1.0.0.0",
    "v2026.11.13.1",
    "v1.0.0-rc",
    "v1.0.0-rc.0",
    "v1.0.0-rc.01",
    "v1.0.0-rc1",
    "v1.0.0-RC.1",
    "v1.0.0-beta.1",
    "v1.0.0-rc.1.1",
    "v1.0.0+1",
    "v1.0.0-rc.1+1",
    "v01.0.0",
    "v1.00.0",
    "v1.0.05",
    "v1.0.x",
    " v1.0.0",
    "v1.0.0\n",
  ])("refuses %j", (tag) => {
    expect(releaseVersion(tag)).toBeNull();
  });

  it("refuses the version that marks a build from source, and its pre-releases", () => {
    expect(releaseVersion("v0.0.0")).toBeNull();
    expect(releaseVersion("v0.0.0-rc.1")).toBeNull();
    expect(releaseVersion("v0.0.1")).toBe("0.0.1");
  });
});

describe("pacmanVersion", () => {
  it("drops the separators pacman can't take, and leaves a release alone", () => {
    expect(pacmanVersion("1.5.0-rc.1")).toBe("1.5.0rc1");
    expect(pacmanVersion("1.5.0-rc.12")).toBe("1.5.0rc12");
    expect(pacmanVersion("1.5.0")).toBe("1.5.0");
  });

  // pacman's own ordering, where it's installed (an Arch machine); the container test covers it in CI.
  const vercmp = (() => {
    try {
      execFileSync("vercmp", ["1", "2"]);
      return (a: string, b: string) => Number(execFileSync("vercmp", [a, b], { encoding: "utf8" }).trim());
    } catch {
      return null;
    }
  })();

  it.skipIf(!vercmp)("sorts as semver does in pacman's vercmp", () => {
    const order = ["1.4.9", "1.5.0-rc.1", "1.5.0-rc.2", "1.5.0-rc.10", "1.5.0", "1.5.1-rc.1", "1.5.1"];
    for (let i = 0; i + 1 < order.length; i++) {
      // With pkgrel, as the repo's database compares them.
      expect(vercmp!(`${pacmanVersion(order[i]!)}-1`, `${pacmanVersion(order[i + 1]!)}-1`)).toBe(-1);
    }
  });
});

describe("prereleaseMismatch", () => {
  it("passes a tag that matches GitHub's pre-release box", () => {
    expect(isPrerelease("1.5.0-rc.1")).toBe(true);
    expect(isPrerelease("1.5.0")).toBe(false);
    expect(prereleaseMismatch("1.5.0-rc.1", true)).toBeNull();
    expect(prereleaseMismatch("1.5.0", false)).toBeNull();
  });

  it("refuses an rc published as a normal release, which would reach everyone", () => {
    expect(prereleaseMismatch("1.5.0-rc.1", false)).toMatch(/would reach everyone/);
  });

  it("refuses a normal release marked as a pre-release, which only Insiders would get", () => {
    expect(prereleaseMismatch("1.5.0", true)).toMatch(/only Insiders/);
  });
});
