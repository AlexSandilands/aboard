import {
  gitHostDefinition,
  clockTime,
  type GitHostAccount,
  type GitHostRateLimit,
  type GitHostStatus,
} from "@repo/contracts";

export type IntegrationTone = "success" | "warning" | "muted";

export interface IntegrationDot {
  tone: IntegrationTone;
  /** What the dot means, read out and shown on hover. */
  label: string;
}

const dot = (tone: IntegrationTone, label: string): IntegrationDot => ({ tone, label });

/** The host's used-up API limit, while it hasn't reset at `now`; else null. */
export function liveRateLimit(account: GitHostAccount, now: number): GitHostRateLimit | null {
  const limit = account.rateLimit ?? null;
  return limit && Date.parse(limit.resetAt) > now ? limit : null;
}

/** Which of the host's APIs a used-up limit is: GitHub calls its REST limit `core`. Requests to the others still go. */
const API_NAMES: Partial<Record<string, string>> = { core: "REST API", graphql: "GraphQL API" };
const apiName = (resource: string) => API_NAMES[resource] ?? `${resource} API`;

/**
 * A git host's dot: its CLI missing or signed out, or a host's sign-in expired, warns; so does a host whose API limit
 * ran out or that the CLI couldn't reach, both still signed in.
 */
export function gitHostDot(status: GitHostStatus | undefined, now = Date.now()): IntegrationDot {
  if (!status) return dot("muted", "Checking");
  const { cli } = gitHostDefinition(status.kind);
  if (!status.available) return dot("warning", `${cli.name} not found`);
  if (!status.authenticated) return dot("warning", `${cli.name} not signed in`);
  if (status.accounts.some((host) => !host.authenticated)) return dot("warning", "A host's sign-in has expired");
  if (status.accounts.some((host) => host.unreachable))
    return dot("warning", `Couldn't reach ${gitHostDefinition(status.kind).label}`);
  if (status.accounts.some((host) => liveRateLimit(host, now))) return dot("warning", "API rate limit reached");
  return dot("success", "Ready");
}

/** What a row says of a git host's CLI, or of one host it is signed in to. */
export interface GitHostRow {
  title: string;
  description: string;
  badge: { variant: "success" | "warning"; text: string };
  /** What to run in a terminal to put it right, when that is what it takes. */
  command: string | null;
}

/**
 * A host's row. A used-up API limit says when it resets and keeps the host signed in, with no hint to sign in again:
 * signing in again wouldn't help, the limit is the account's. Nor would it for a host the CLI couldn't reach (the
 * network is down): the board checks again shortly. `several`: it is one of several hosts, which may have the same
 * account, so the title says which.
 */
export function gitHostAccountRow(
  kind: GitHostStatus["kind"],
  account: GitHostAccount,
  now = Date.now(),
  several = false,
): GitHostRow {
  const { cli, label } = gitHostDefinition(kind);
  if (!account.authenticated) {
    return {
      title: `${cli.name} on ${account.host}`,
      description: `The sign-in${account.login ? ` of ${account.login}` : ""} has expired. Sign in again in a terminal:`,
      badge: { variant: "warning", text: "Not signed in" },
      command: cli.loginCommand(account.host),
    };
  }
  const row = {
    title: `Using ${cli.name}${account.login ? ` as ${account.login}` : ""}${several ? ` on ${account.host}` : ""}`,
    command: null,
  };
  const signedIn = `Signed in to ${account.host} on this computer.`;
  if (account.unreachable) {
    return {
      ...row,
      description: `${signedIn} Couldn't reach ${account.host} to check the sign-in, so requests to it may fail until the network is back. The board checks again shortly.`,
      badge: { variant: "warning", text: `Can't reach ${account.host}` },
    };
  }
  const limit = liveRateLimit(account, now);
  if (limit) {
    return {
      ...row,
      description: `${signedIn} ${label}'s ${apiName(limit.resource)} limit reached, resets at ${clockTime(limit.resetAt)}: requests that use it wait until then.`,
      badge: { variant: "warning", text: "Rate limited" },
    };
  }
  return {
    ...row,
    description: "Pull requests are read, reviewed and merged as you",
    badge: { variant: "success", text: "Signed in" },
  };
}
