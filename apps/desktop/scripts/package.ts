/**
 * Packages the desktop app with electron-builder into `release/`, for the platform it runs on: the NSIS installer on
 * Windows; AppImage, .deb, .rpm and a tarball on Linux (the Arch packages repackage the tarball); a .dmg and a .zip for
 * Apple silicon on a Mac. Config lives here rather than in a static file so the product name and id come from BRAND. Expects the web build, server bundle and
 * main bundle to exist: run via `pnpm desktop:package`.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pkg from "../../../package.json" with { type: "json" };
import { BRAND, BRAND_REPOSITORY, brandEnv } from "@repo/contracts";
import { Arch, Platform, build } from "electron-builder";

const root = fileURLToPath(new URL("../", import.meta.url));
const inputs = ["dist/main.mjs", "dist/icons/icon.png", "../server/dist/server.mjs", "../web/dist/index.html"];
const missing = inputs.filter((path) => !existsSync(root + path));
if (missing.length > 0) throw new Error(`Missing build output: ${missing.join(", ")}. Run \`pnpm desktop:build\`.`);

/**
 * What each host builds, unless the command line names targets (`pnpm desktop:package tar.gz`). The .rpm needs
 * rpmbuild installed: the `rpm` package on Debian and Ubuntu.
 */
const TARGETS: Partial<Record<NodeJS.Platform, { platform: Platform; arch: Arch; targets: string[] }>> = {
  win32: { platform: Platform.WINDOWS, arch: Arch.x64, targets: ["nsis"] },
  linux: { platform: Platform.LINUX, arch: Arch.x64, targets: ["AppImage", "deb", "rpm", "tar.gz"] },
  darwin: { platform: Platform.MAC, arch: Arch.arm64, targets: ["dmg", "zip"] },
};
const host = TARGETS[process.platform];
if (!host) throw new Error(`No package targets for ${process.platform}.`);
const requested = process.argv.slice(2);
if (!BRAND_REPOSITORY)
  throw new Error("The root package.json `repository` must be a GitHub URL: the updater reads releases from it.");
/**
 * For trying updates locally only: a build that reads its feed from this URL (a folder you serve with a newer build's
 * files and `latest*.yml`) instead of GitHub. Release builds never set it.
 */
const testFeed = process.env[brandEnv("UPDATE_FEED_URL")];

/**
 * The Mac app is signed with the certificate in `CSC_LINK` and notarized with the `APPLE_*` variables, as electron-builder
 * reads them itself. Without a certificate it is signed ad hoc, for no one in particular: Apple silicon runs nothing
 * unsigned. An unset release secret arrives as an empty variable, which electron-builder would take for a certificate.
 */
for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]) {
  if (process.env[name]?.trim() === "") delete process.env[name];
}
const adHoc = process.platform === "darwin" && !process.env.CSC_LINK;
const macSigning = adHoc ? { identity: "-", hardenedRuntime: false, notarize: false } : {};

/** Every install carries the license and the third-party notices. */
const licenses = [
  { from: "../../LICENSE", to: "LICENSE" },
  { from: "../../NOTICE", to: "NOTICE" },
];

await build({
  projectDir: root,
  targets: host.platform.createTarget(requested.length > 0 ? requested : host.targets, host.arch),
  publish: "never",
  config: {
    // Where the packaged app looks for updates: electron-builder writes `app-update.yml` into resources and the
    // `latest*.yml` feed and blockmaps beside the installers. It never uploads (`publish: "never"` above); CI
    // does. The repo is spelled out because electron-builder can't work it out from a tag checkout, and a GH_TOKEN in
    // the environment then made it crash after building (a3644be9).
    publish: testFeed
      ? { provider: "generic", url: testFeed }
      : { provider: "github", owner: BRAND_REPOSITORY.owner, repo: BRAND_REPOSITORY.repo, releaseType: "release" },
    appId: `com.${BRAND.id}.desktop`,
    productName: BRAND.name,
    executableName: BRAND.id,
    // Matches the app's own package.json name/version at runtime instead of `@repo/desktop`.
    extraMetadata: {
      name: BRAND.id,
      version: BRAND.version,
      description: pkg.description,
      author: pkg.author,
      homepage: pkg.homepage,
      license: pkg.license,
      desktopName: `${BRAND.id}.desktop`,
    },
    directories: { output: "release" },
    // Main is fully bundled and the server runs from resources, so the asar needs no node_modules.
    files: ["dist/**", "package.json", "!node_modules/**"],
    // Beside the executable, except on a Mac, where a signed app may have no files of its own there.
    extraFiles: process.platform === "darwin" ? [] : licenses,
    extraResources: [
      { from: "../server/dist", to: "server" },
      { from: "../web/dist", to: "web" },
      ...(process.platform === "darwin" ? licenses : []),
    ],
    win: { icon: "dist/icons/icon.png" },
    mac: {
      icon: "dist/icons/icon-mac.png",
      category: "public.app-category.developer-tools",
      // Names the .app too, which is what Finder and the Dock show.
      executableName: BRAND.name,
      artifactName: `${BRAND.name}-\${version}-mac-\${arch}.\${ext}`,
      entitlements: "assets/entitlements.mac.plist",
      entitlementsInherit: "assets/entitlements.mac.plist",
      // What macOS shows as it asks the user whether the app may open a session in Terminal; without it, it refuses.
      extendInfo: { NSAppleEventsUsageDescription: "Agents' sessions open in Terminal." },
      ...macSigning,
    },
    linux: {
      icon: "dist/icons/icon.png",
      category: "Development",
      // electron-builder reads these from the desktop workspace's package.json, before extraMetadata applies.
      maintainer: pkg.author,
      vendor: pkg.author,
      synopsis: "Mission control for your coding agents",
      // Electron gives windows this as their Wayland app id and X11 class, so docks match them to the menu entry.
      syncDesktopName: true,
      // The tarball's name; the other Linux targets set their own below.
      artifactName: `${BRAND.id}-\${version}-linux-\${arch}.\${ext}`,
    },
    appImage: { artifactName: `${BRAND.name}-\${version}-\${arch}.\${ext}` },
    deb: { artifactName: `${BRAND.id}_\${version}_\${arch}.\${ext}` },
    rpm: { artifactName: `${BRAND.id}-\${version}.\${arch}.\${ext}` },
    npmRebuild: false,
    electronFuses: {
      // T3 Code and VS Code terminals export ELECTRON_RUN_AS_NODE; it must not turn the app into Node.
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      // The key is in the user's keychain, which knows an ad-hoc app only by its exact build: after each update macOS
      // would ask for the user's password, and the app reaches no server until it is given. Its cookies are then kept
      // as they are, in a file only the user can read. A certificate turns this on, and existing cookies stay valid.
      enableCookieEncryption: !adHoc,
      onlyLoadAppFromAsar: true,
      grantFileProtocolExtraPrivileges: false,
    },
    nsis: {
      artifactName: `${BRAND.name}-Setup-\${version}.\${ext}`,
      oneClick: true,
      perMachine: false,
    },
  },
});
