import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { pacmanVersion, prereleaseMismatch, releaseVersion } from "./release-version.ts";

describe("releaseVersion", () => {
  it.each([
    "",
    "1.0.0",
    "V1.0.0",
    "v1.0",
    "v1.0.0.0",
    "v1.0.0-rc",
    "v1.0.0-rc.0",
    "v1.0.0-rc.01",
    "v1.0.0-beta.1",
    "v1.0.0+1",
    "v01.0.0",
    " v1.0.0",
    "v1.0.0\n",
  ])("refuses %j", (tag) => {
    expect(releaseVersion(tag)).toBeNull();
  });
});

describe("pacmanVersion", () => {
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
  it("refuses an rc published as a normal release, which would reach everyone", () => {
    expect(prereleaseMismatch("1.5.0-rc.1", false)).toMatch(/would reach everyone/);
  });
});
