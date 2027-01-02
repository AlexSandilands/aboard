import { z } from "zod";
import type { GitHubRepository } from "./brand.ts";
import { type DesktopRelease, splitReleaseNotes } from "./desktop.ts";
import type { CortexRelease } from "./cortexUpdate.ts";
import { SERVER_CHECKSUMS } from "./fleet/runnerInstall.ts";

// The product's releases on GitHub, as the desktop app and Cortex both read them (docs/features/releases.md).

/**
 * Release versions are semver: `1.4.2`, or an Insiders pre-release `1.5.0-rc.1` (see scripts/release-version.ts). The
 * committed `0.0.0` is a build from source, and so is anything else.
 */
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/;

/** Major, minor, patch and rc number; a release counts as rc Infinity, since it comes after its own rcs. */
function releaseParts(version: string): number[] | null {
  const match = RELEASE_VERSION.exec(version);
  if (!match) return null;
  const parts = match.slice(1, 4).map(Number);
  return parts.some((part) => part > 0) ? [...parts, match[4] ? Number(match[4]) : Infinity] : null;
}

export function isReleaseVersion(version: string): boolean {
  return releaseParts(version) !== null;
}

/** An Insiders pre-release (`1.5.0-rc.1`), which only an install with Insiders on is offered. */
export function isPrereleaseVersion(version: string): boolean {
  return isReleaseVersion(version) && version.includes("-");
}

/**
 * Whether `candidate` is a later release than `current`, as semver orders them: `1.5.0-rc.2` after `1.5.0-rc.1`, and
 * `1.5.0` after both. Anything that isn't a release version never is.
 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = releaseParts(candidate);
  const b = releaseParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

/** The release page of a version, or the list of releases. */
export function releaseNotesUrl(repo: GitHubRepository, version: string | null): string {
  const base = `https://github.com/${repo.owner}/${repo.repo}/releases`;
  return version ? `${base}/tag/v${version}` : base;
}

/**
 * The fields of an entry in GitHub's `GET /repos/{owner}/{repo}/releases` that the desktop
 * app and Cortex read; the rest is ignored.
 */
const GitHubApiRelease = z.object({
  tag_name: z.string(),
  name: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  published_at: z.string().nullable().optional(),
  html_url: z.string(),
  assets: z.array(z.object({ name: z.string() })).optional(),
});
type GitHubApiRelease = z.infer<typeof GitHubApiRelease>;

/** A published release of GitHub's list, with its version. */
interface PublishedRelease {
  version: string;
  prerelease: boolean;
  entry: GitHubApiRelease;
}

/** Newest first. */
const byVersionDesc = (a: PublishedRelease, b: PublishedRelease): number =>
  isNewerVersion(a.version, b.version) ? -1 : isNewerVersion(b.version, a.version) ? 1 : 0;

/**
 * The published releases in a GitHub API response, newest first. Drafts are dropped, and so is any tag that isn't
 * `v<semver>` or `v<semver>-rc.N`: the rolling `pacman` release (docs/features/releases.md) and anything hand-made.
 * Pre-releases (a `-rc.N` tag, or a release GitHub marks as one) are kept only with `prereleases`. An entry that
 * doesn't fit the shape is skipped, not fatal; a response that isn't a list is null.
 */
function publishedReleases(value: unknown, prereleases: boolean): PublishedRelease[] | null {
  if (!Array.isArray(value)) return null;
  const releases = new Map<string, PublishedRelease>();
  for (const item of value) {
    const parsed = GitHubApiRelease.safeParse(item);
    if (!parsed.success || parsed.data.draft) continue;
    const entry = parsed.data;
    const version = /^v(\d+\.\d+\.\d+(?:-rc\.\d+)?)$/.exec(entry.tag_name)?.[1];
    if (!version || !isReleaseVersion(version) || releases.has(version)) continue;
    const prerelease = entry.prerelease === true || isPrereleaseVersion(version);
    if (prerelease && !prereleases) continue;
    releases.set(version, { version, prerelease, entry });
  }
  return [...releases.values()].sort(byVersionDesc);
}

/** The releases with their notes, newest first; Insiders pre-releases only with `insiders`. Null as above. */
export function parseGitHubReleases(value: unknown, insiders = false): DesktopRelease[] | null {
  return (
    publishedReleases(value, insiders)?.map(({ version, entry }) => ({
      version,
      name: entry.name?.trim() || `v${version}`,
      publishedAt: entry.published_at ?? null,
      url: entry.html_url,
      ...splitReleaseNotes(entry.body),
    })) ?? null
  );
}

/** A release as Cortex keeps it between its checks. */
export const ServerRelease = z.object({
  version: z.string(),
  prerelease: z.boolean(),
  url: z.string(),
  publishedAt: z.string().nullable(),
  /** Whether it had `SHA256SUMS-server.txt`, which release.yml uploads once its other server files and its image are there. */
  complete: z.boolean(),
});
export type ServerRelease = z.infer<typeof ServerRelease>;

/** The published releases in a GitHub API response as Cortex keeps them, pre-releases too, newest first. Null as above. */
export function parseServerReleases(value: unknown): ServerRelease[] | null {
  return (
    publishedReleases(value, true)?.map(({ version, prerelease, entry }) => ({
      version,
      prerelease,
      url: entry.html_url,
      publishedAt: entry.published_at ?? null,
      complete: entry.assets?.some(({ name }) => name === SERVER_CHECKSUMS) ?? false,
    })) ?? null
  );
}

/** The release to offer a Cortex on `current`: the newest one past it that is `complete`, newest first in `releases`. */
export function newestServerRelease(
  releases: readonly ServerRelease[],
  by: { current: string; prereleases: boolean },
): CortexRelease | null {
  return newerReleases(releases, by).find(({ complete }) => complete)?.release ?? null;
}

/** The newest release past `current`, when it is out but not `complete` yet. */
export function upcomingServerRelease(
  releases: readonly ServerRelease[],
  by: { current: string; prereleases: boolean },
): CortexRelease | null {
  const newest = newerReleases(releases, by)[0];
  return newest && !newest.complete ? newest.release : null;
}

/** The releases past `current`, newest first. */
function newerReleases(
  releases: readonly ServerRelease[],
  { current, prereleases }: { current: string; prereleases: boolean },
): Array<{ release: CortexRelease; complete: boolean }> {
  return releases.flatMap(({ complete, publishedAt, ...release }) => {
    if (!publishedAt || (release.prerelease && !prereleases) || !isNewerVersion(release.version, current)) return [];
    return [{ release: { ...release, publishedAt }, complete }];
  });
}
