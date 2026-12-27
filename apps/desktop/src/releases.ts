import {
  BRAND,
  type DesktopReleaseList,
  type GitHubRepository,
  isNewerVersion,
  isReleaseVersion,
  parseGitHubReleases,
  releaseNotesUrl,
} from "@repo/contracts";
import { describeReleasesError } from "./shell.logic.ts";

const FETCH_TIMEOUT_MS = 20_000;
/** GitHub's most per page; a year of weekly releases. Older ones stay on the release page. */
const PER_PAGE = 100;

/**
 * GitHub's list of a repo's releases (`/repos/:owner/:repo/releases`), newest first, as GitHub sent it: drafts are
 * left out for anyone without push access, pre-releases are in. Through the given fetch, so it goes through the
 * system proxy like the rest of the app.
 */
export async function fetchGitHubReleases(
  repo: GitHubRepository,
  fetch: typeof globalThis.fetch,
  perPage = PER_PAGE,
): Promise<unknown> {
  const response = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases?per_page=${perPage}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": `${BRAND.id}-desktop` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  // 403 and 429 are GitHub's rate limit for unauthenticated requests: 60 an hour per address.
  if (response.status === 403 || response.status === 429) {
    throw new Error("GitHub's rate limit was reached. Try again in a while.");
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export interface ReleaseFeedOptions {
  /** Where releases live; null (no GitHub `repository`) has none to read. */
  repo: GitHubRepository | null;
  /** The running version: later releases (not installed yet) are left out. */
  currentVersion: string;
  /** Whether Insiders is on now: only then are pre-releases listed. Read on every list, as it can change. */
  insiders: () => boolean;
  /** Electron's `net.fetch`, so the request goes through the system proxy like the rest of the app. */
  fetch: typeof globalThis.fetch;
}

/**
 * The published releases, for the release notes dialog: read from the GitHub releases API the first time they're
 * asked for, then kept for the rest of the run. A failure isn't kept, so opening the dialog again tries again.
 */
export class ReleaseFeed {
  /** GitHub's answer, kept whole so turning Insiders on or off lists from it again. */
  private answer: unknown = null;
  private loading: Promise<DesktopReleaseList> | null = null;

  constructor(private readonly options: ReleaseFeedOptions) {}

  list(): Promise<DesktopReleaseList> {
    if (this.answer !== null) return Promise.resolve(this.listed(this.answer));
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private listed(answer: unknown): DesktopReleaseList {
    const { currentVersion } = this.options;
    const parsed = parseGitHubReleases(answer, this.options.insiders()) ?? [];
    // A build from source has no release version; it shows them all.
    const releases = isReleaseVersion(currentVersion)
      ? parsed.filter((release) => !isNewerVersion(release.version, currentVersion))
      : parsed;
    return { ok: true, releases };
  }

  private async load(): Promise<DesktopReleaseList> {
    const { repo } = this.options;
    if (!repo) return { ok: false, error: "This build has no GitHub repository to read releases from.", url: null };
    try {
      const answer = await fetchGitHubReleases(repo, this.options.fetch);
      if (!parseGitHubReleases(answer)) throw new Error("GitHub's answer wasn't a list of releases.");
      this.answer = answer;
      return this.listed(answer);
    } catch (error) {
      console.warn(`[${BRAND.id}] releases:`, error instanceof Error ? error.message : error);
      return { ok: false, error: describeReleasesError(error), url: releaseNotesUrl(repo, null) };
    }
  }
}
