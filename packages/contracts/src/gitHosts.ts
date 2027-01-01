import { z } from "zod";

// The git hosts the board talks to for pull requests, issues and the backup repo. Each kind has a pure definition
// here (what to call things, which CLI signs in, which hosts are its own) that the server and the web app share; the
// server's GitHost (apps/server/src/integrations/git/gitHost.ts) carries the behaviour. Only GitHub exists today
// (docs/decisions/0014-git-hosts.md).

/** How often an open pull request that nothing is happening on is read again; busy ones are read sooner. */
export const PR_POLL_INTERVAL_MS = 2 * 60_000;

/** "2 minutes", "minute", "90 seconds": an interval as it follows "every". */
export const everyInterval = (ms: number): string => {
  const [count, unit] = ms % 60_000 === 0 ? [ms / 60_000, "minute"] : [Math.round(ms / 1000), "second"];
  return count === 1 ? unit : `${count} ${unit}s`;
};

export const GitHostKind = z.enum(["github"]);
export type GitHostKind = z.infer<typeof GitHostKind>;

export interface GitHostDefinition {
  kind: GitHostKind;
  /** The host's name, as people say it: "GitHub". */
  label: string;
  /** Its main site, where the CLI makes a new repository (the backup's): "github.com". */
  site: string;
  /** What the host calls a pull request, short ("PR") and in full ("pull request"). */
  terminology: { short: string; long: string };
  /** The CLI the board borrows its sign-in from. */
  cli: {
    /** The command: "gh". */
    name: string;
    /** "GitHub CLI". */
    label: string;
    /** The command that signs it in, to a given host when there is one. */
    loginCommand(host?: string): string;
  };
  /**
   * Whether a host name is this kind's without asking its CLI. Any other host is this kind's only once the CLI is
   * signed in to it, since any URL with `/owner/repo/pull/n` parses as a PR.
   */
  claimsHost(host: string): boolean;
}

export const GITHUB_HOST: GitHostDefinition = {
  kind: "github",
  label: "GitHub",
  site: "github.com",
  terminology: { short: "PR", long: "pull request" },
  cli: {
    name: "gh",
    label: "GitHub CLI",
    loginCommand: (host) => (host ? `gh auth login --hostname ${host}` : "gh auth login"),
  },
  // github.com, GHE.com data residency, and Enterprise Server instances named for it (`github.example.com`).
  claimsHost(host) {
    const h = host.toLowerCase();
    return h === "github.com" || h.endsWith(".ghe.com") || h.split(".").includes("github");
  },
};

export const GIT_HOST_DEFINITIONS: Record<GitHostKind, GitHostDefinition> = { github: GITHUB_HOST };

export const gitHostDefinition = (kind: GitHostKind): GitHostDefinition => GIT_HOST_DEFINITIONS[kind];

/** A host's API allowance that ran out: which one (GitHub's `core`, `graphql`, …) and when it comes back. */
export const GitHostRateLimit = z.object({ resource: z.string(), resetAt: z.string() });
export type GitHostRateLimit = z.infer<typeof GitHostRateLimit>;

/** One host the CLI holds a login for. */
export const GitHostAccount = z.object({
  host: z.string(),
  login: z.string().nullable(),
  authenticated: z.boolean(),
  /**
   * Set while the host's API limit is used up. The login still counts as signed in: the CLI can't check it until the
   * reset, which is not the same as being signed out. Absent or null otherwise.
   */
  rateLimit: GitHostRateLimit.nullable().optional(),
  /**
   * Set when the CLI couldn't reach the host to check the login (the network is down, as just after a resume from
   * sleep). The login still counts as signed in: the CLI holds one, and the host never said it was bad. Absent otherwise.
   */
  unreachable: z.boolean().optional(),
});
export type GitHostAccount = z.infer<typeof GitHostAccount>;

/** One git host kind as the board can use it now: its CLI, and the hosts that CLI is signed in to. */
export const GitHostStatus = z.object({
  kind: GitHostKind,
  /** Whether the CLI is installed. */
  available: z.boolean(),
  /** The CLI's version, when it reports one. */
  version: z.string().nullable(),
  /** Signed in to at least one host. */
  authenticated: z.boolean(),
  error: z.string().nullable(),
  /** Hosts the CLI holds a login for. Empty when it is too old to report them. */
  accounts: z.array(GitHostAccount),
});
export type GitHostStatus = z.infer<typeof GitHostStatus>;

/** "19:54" in the local time zone, for when a rate limit resets. */
export function clockTime(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** What the board says of a used-up API limit: "GitHub API rate limit reached on github.com, resets at 19:54". */
export function rateLimitMessage(label: string, host: string | null, resetAt: string | null): string {
  const on = host ? ` on ${host}` : "";
  return `${label} API rate limit reached${on}${resetAt ? `, resets at ${clockTime(resetAt)}` : ""}`;
}
