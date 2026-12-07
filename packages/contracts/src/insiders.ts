/**
 * The Insiders channel's names, shared by the release scripts and the desktop app. Imports nothing but the brand, so
 * `scripts/arch-package.ts` can run without the workspace's dependencies (the release's pacman job has none).
 */
import { BRAND } from "./brand.ts";

/** The pacman repo's package that gets every release, Insiders pre-releases included. */
export const INSIDERS_PKGNAME = `${BRAND.id}-insiders`;

/**
 * What the insiders package writes to the app's `resources/package-type`, which the app reads to know that pacman
 * serves it pre-releases. The other Arch packages write none, as the tarball has none.
 */
export const INSIDERS_PACKAGE_TYPE = "pacman-insiders";
