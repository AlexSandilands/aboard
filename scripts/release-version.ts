/**
 * Checks a release tag and stamps its version into the root package.json, which BRAND (and so the app, the installer
 * names and the Arch packages) reads. Releases are semver, `v1.4.2`: three numbers with no leading zeros, because
 * electron-builder needs valid semver. An Insiders pre-release adds `-rc.N` (`v1.5.0-rc.1`) and nothing else: it's
 * the one suffix pacman's form (`pacmanVersion`) is known to sort below its release. Run by the release workflow
 * before building:
 *
 *   node scripts/release-version.ts v1.5.0-rc.1                     stamps and prints `1.5.0-rc.1`
 *   node scripts/release-version.ts v1.5.0-rc.1 --prerelease true   also refuses a tag that doesn't match the release
 *   node scripts/release-version.ts v1.5.0-rc.1 --pacman            stamps and prints `1.5.0rc1`
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const NUMBER = "(?:0|[1-9]\\d*)";
const TAG = new RegExp(`^v(${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-rc\\.[1-9]\\d*)?)$`);

/** The committed version, which marks a build from source (the app checks for no updates then), so never a release. */
const SOURCE_VERSION = "0.0.0";

/** `v1.4.2` → `1.4.2`, `v1.5.0-rc.1` → `1.5.0-rc.1`, or null for anything else. */
export function releaseVersion(tag: string): string | null {
  const version = TAG.exec(tag)?.[1];
  // An rc of it would be a pre-release of a build from source.
  return version && version.split("-")[0] !== SOURCE_VERSION ? version : null;
}

/** Whether a release version is an Insiders pre-release, which GitHub must mark as one. */
export function isPrerelease(version: string): boolean {
  return version.includes("-");
}

/**
 * The version as pacman writes it: no `-`, which separates pkgrel. `1.5.0-rc.1` → `1.5.0rc1`, with nothing between the
 * numbers and `rc`: vercmp sorts `1.5.0rc1` below `1.5.0`, but `1.5.0.rc1` or `1.5.0_rc1` above it, which would leave
 * an Insiders install on the rc after the release.
 */
export function pacmanVersion(version: string): string {
  return version.replace(/-rc\.(\d+)$/, "rc$1");
}

/** Why the tag and GitHub's pre-release box disagree, and which box to tick, or null when they agree. */
export function prereleaseMismatch(version: string, markedPrerelease: boolean): string | null {
  if (isPrerelease(version) && !markedPrerelease) {
    return `v${version} is an Insiders build, but the release isn't marked as a pre-release, so it would reach everyone. Tick "Set as a pre-release".`;
  }
  if (!isPrerelease(version) && markedPrerelease) {
    return `v${version} is a normal release, but it's marked as a pre-release, so only Insiders would get it. Untick "Set as a pre-release" and tick "Set as the latest release".`;
  }
  return null;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { prerelease: { type: "string" }, pacman: { type: "boolean", default: false } },
  });
  const tag = positionals[0] ?? "";
  const version = releaseVersion(tag);
  if (!version) {
    console.error(
      `"${tag}" isn't a release tag. Tag releases vMAJOR.MINOR.PATCH with no leading zeros, and Insiders pre-releases vMAJOR.MINOR.PATCH-rc.N: v1.4.2, v1.5.0-rc.1.`,
    );
    process.exit(1);
  }
  if (values.prerelease !== undefined) {
    if (values.prerelease !== "true" && values.prerelease !== "false") {
      console.error(`--prerelease takes true or false, not "${values.prerelease}".`);
      process.exit(1);
    }
    const mismatch = prereleaseMismatch(version, values.prerelease === "true");
    if (mismatch) {
      console.error(`${mismatch} Then run the workflow again.`);
      process.exit(1);
    }
  }
  const file = fileURLToPath(new URL("../package.json", import.meta.url));
  const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);
  console.log(values.pacman ? pacmanVersion(version) : version);
}
