// A project's repository address, `github.com/owner/repo`: how a server with none of the user's folders names a project
// (docs/features/cortex.md#projects-by-repository), and how two checkouts are known to be of one repository.

/**
 * The host and repository an `origin` URL names (`https://github.com/acme/app.git`, `git@github.com:acme/app`),
 * lower-cased, or null for anything else (a local path): then there is nothing to compare a PR's repository with. A login
 * ends at the last `@` before the path, as git reads it, so no part of a password with an `@` is taken for the host.
 */
export function remoteRepo(url: string): { host: string; repo: string } | null {
  const match =
    /^(?:https?|ssh|git):\/\/(?:[^/]*@)?([^@/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(url) ??
    /^[^/\s]+@([^@:/\s]+):(.+?)(?:\.git)?\/?$/.exec(url);
  return match ? { host: match[1]!.toLowerCase(), repo: match[2]!.toLowerCase() } : null;
}

/** `host/owner/repo` without a scheme. The dot in the host is what tells it from a relative path. */
const BARE_ADDRESS = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i;

/** `host:owner/repo`: git's short form with no user, which needs the dot in the host for the same reason. */
const BARE_SCP = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+):(?!\d+\/)([^/].*?)(?:\.git)?\/?$/i;

/**
 * `host:owner/repo` as a checkout's remote, whose host needs no dot: git takes it for SSH wherever the colon comes before
 * any slash. Not a host of one letter (a Windows drive), another transport's `name::address`, nor a path from the root.
 */
const ORIGIN_SCP = /^([^@/:\s[\]]{2,}):([^/:].*?)(?:\.git)?\/?$/;

/** Other names GitHub answers to: its website's, and the host of its SSH over the HTTPS port. */
const GITHUB_HOSTS = new Set(["www.github.com", "ssh.github.com"]);

/** The address `value` names as a remote with a scheme or a user, or in one of the `bare` forms. */
function addressIn(value: string, bareForms: readonly RegExp[]): string | null {
  const text = value.trim();
  if (/[\s?#\\]/.test(text)) return null;
  const bare = bareForms.map((form) => form.exec(text)).find((match) => match !== null);
  const found = remoteRepo(text) ?? (bare && { host: bare[1]!.toLowerCase(), repo: bare[2]!.toLowerCase() });
  if (!found) return null;
  const host = GITHUB_HOSTS.has(found.host) ? "github.com" : found.host;
  // GitHub has no nested groups, so the rest of a pasted link is a page of the repository (`/pull/3`, `/tree/main`).
  // GitLab's groups nest, and it puts `/-/` before a page instead.
  const path = found.repo.split("/-/", 1)[0]!.replace(/\.git$/, "");
  const parts = host === "github.com" ? path.split("/").slice(0, 2) : path.split("/");
  if (parts.length < 2 || parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return `${host}/${parts.join("/")}`;
}

/**
 * The address a git remote, a repository's web page or an address itself names: `host/owner/repo`, lower case, the same
 * for a repository's SSH and HTTPS forms. Null for anything else, a path on disk above all. For what a person or an
 * agent gives; `originAddressOf` reads what a checkout has configured.
 */
export const repositoryAddressOf = (value: string): string | null => addressIn(value, [BARE_SCP, BARE_ADDRESS]);

/**
 * The address a checkout's configured `origin` names, read as git reads it: with no scheme and no `host:`,
 * `mirror.example/team/app.git` is a folder beside the checkout, not a repository on that host. `forge:team/app.git` is
 * one on `forge`, which may be a name only that computer knows (`mayBeHostAlias`).
 */
export const originAddressOf = (origin: string): string | null => addressIn(origin, [ORIGIN_SCP]);

/**
 * An address as a URL, which reads back as that address whatever its host. By itself one whose host has no dot doesn't:
 * `forge/team/app` may be a path.
 */
export const repositoryUrl = (address: string): string => `https://${address}`;

/**
 * Whether an address's host may be a name only one computer knows: an alias in its `~/.ssh/config`, which people with
 * two accounts clone by (`git@github-work:acme/app`, `git@github.com-work:acme/app`). A guess from its form, no dot or an
 * ending no domain has: a host on the user's own network can look the same, and an alias like `github.work` doesn't.
 */
export function mayBeHostAlias(address: string): boolean {
  const labels = address.split("/", 1)[0]!.split(".");
  if (labels.length === 4 && labels.every((label) => /^\d+$/.test(label))) return false;
  return labels.length < 2 || !/^(?:[a-z]+|xn--[a-z\d-]+)$/i.test(labels.at(-1)!);
}

/** `text` with the user and password taken out of every URL in it: `https://me:token@host/…` is `https://host/…`. */
export const withoutLogins = (text: string): string => text.replaceAll(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/"<>]*@/gi, "$1");

/** A repository as somebody gave it, without a login: also one in git's form with no scheme, `me:token@host:owner/repo`. */
export const withoutLogin = (repository: string): string =>
  withoutLogins(repository.trim()).replace(/^[^\s/@:]+:[^\s/]*@/, "");

/** The repository's own name, the end of its address: a new project's title. */
export const repositoryName = (address: string): string => address.slice(address.lastIndexOf("/") + 1);

/** The host and `owner/repo` a repository address names, as a git host's API takes them; null for anything else. */
export function repositoryAt(address: string): { host: string; repo: string } | null {
  const slash = address.indexOf("/");
  if (slash <= 0 || !address.slice(slash + 1).includes("/")) return null;
  return { host: address.slice(0, slash), repo: address.slice(slash + 1) };
}

/**
 * Whether a pull request is of the repository at `address`. One cloned by a host alias is told by its owner and name
 * alone, as no pull request names that host.
 */
export function isOfRepository(ref: { host: string; repo: string }, address: string): boolean {
  const [own, theirs] = [address.toLowerCase(), `${ref.host}/${ref.repo}`.toLowerCase()];
  if (own === theirs) return true;
  return mayBeHostAlias(own) && own.slice(own.indexOf("/")) === theirs.slice(theirs.indexOf("/"));
}
