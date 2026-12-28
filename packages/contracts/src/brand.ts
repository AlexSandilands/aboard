import pkg from "../../../package.json" with { type: "json" };

/**
 * Product identity, read from the root package.json (`name`, `displayName`, `version`). Everything that names the
 * product — env vars, data dir, MCP server name, storage keys, UI title — derives from here, so a
 * rename is a package.json edit.
 */
export const BRAND = {
  /** Lowercase id: MCP server name, data dir, storage keys, temp-dir prefixes. */
  id: pkg.name,
  /** Display name for UI and agent-facing text. */
  name: pkg.displayName,
  version: pkg.version,
} as const;

/** Environment variable name, e.g. `brandEnv("HOME")` → `ABOARD_HOME`. */
export const brandEnv = (key: string): string => `${BRAND.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${key}`;

/** Namespaced browser storage key, e.g. `storageKey("theme")` → `aboard:theme`. */
export const storageKey = (key: string): string => `${BRAND.id}:${key}`;

/**
 * Where a repository keeps its verify step (repoVerify.ts), relative to its root and with `/` on every OS, e.g.
 * `.aboard/verify.json`. The repo's owner commits it; nothing of the product's ever writes it.
 */
export const verifyFilePath = (): string => `.${BRAND.id}/verify.json`;

/** Header REST clients use to say which agent made a write. */
export const ACTOR_HEADER = `x-${BRAND.id}-actor`;

/**
 * On `GET /api/board`: how many changes the board had published when it was read. The event stream opens with the same
 * count, so a page that read the board first knows whether it missed any (docs/features/live-sync.md#the-first-load).
 */
export const BOARD_REVISION_HEADER = `x-${BRAND.id}-revision`;

/** A GitHub repository, as the desktop updater and the release workflow need it. */
export interface GitHubRepository {
  owner: string;
  repo: string;
}

/**
 * Reads owner and repo from a package.json `repository` URL (`git+https://github.com/o/r.git`, `https://github.com/o/r`,
 * `git@github.com:o/r.git` or the `github:o/r` shorthand). Null for anything not on GitHub.
 */
export function parseGitHubRepository(url: string): GitHubRepository | null {
  const match =
    /^(?:github:|(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match ? { owner: match[1]!, repo: match[2]! } : null;
}

/** Where the product's releases are published: the root package.json `repository`, when it is on GitHub. */
export const BRAND_REPOSITORY = parseGitHubRepository(pkg.repository.url);
