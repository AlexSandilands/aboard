import { clockTime, type GitHostRateLimit } from "@repo/contracts";
import type { Logger } from "../util.ts";

// GitHub's API limits as the board's own requests see them (the `x-ratelimit-*` headers on every answer), per host and
// resource: so the poller can ease off before a limit runs out, requests that would be refused aren't sent, and the
// log can say how much of a used-up limit was the board's and how much someone else's (an agent's own `gh`).

/** Below this share of a limit left, the board keeps to the reads that matter (the poller's hot PRs). */
export const LOW_WATER = 0.1;

/** Which API a request went to. Each answers against its own limit: REST `core`, and `graphql`. */
export type GithubApiKind = "rest" | "graphql";

const DEFAULT_RESOURCE: Record<GithubApiKind, string> = { rest: "core", graphql: "graphql" };

/** One limit's window, as the latest answer gave it. */
export interface RateWindow {
  resource: string;
  limit: number;
  remaining: number;
  /** What GitHub counts as used in the window: the board's calls and anyone else's on the same account. */
  used: number;
  /** When the window resets, ms since the epoch. */
  resetAt: number;
  /** The board's own requests that GitHub answered in this window. */
  boardCalls: number;
}

export interface GithubRateLimits {
  /** Notes an answer from `host`'s API of this kind: its headers, and one more call of the board's. */
  record(host: string, kind: GithubApiKind, headers: Headers): void;
  /** Notes that the host refused a request of this kind for its rate limit, until `resetAt` (ISO) if known. */
  refused(host: string, kind: GithubApiKind, resetAt: string | null): void;
  /** The limit requests of this kind would be refused by now, until its reset; null when they'd go through. */
  exhausted(host: string, kind: GithubApiKind): GitHostRateLimit | null;
  /** Whether less than LOW_WATER of that limit is left, before its reset. */
  low(host: string, kind: GithubApiKind): boolean;
  /** The windows seen for a host, for tests and diagnostics. */
  windows(host: string): RateWindow[];
}

const num = (headers: Headers, name: string): number | null => {
  const value = headers.get(name);
  if (value === null || value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export function createGithubRateLimits(deps: { log?: Logger; now?: () => number } = {}): GithubRateLimits {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  /** By `host\nresource`. */
  const windows = new Map<string, RateWindow>();
  /** By `host\nkind`: the resource a request of that kind last answered against. */
  const resourceOf = new Map<string, string>();
  /** By `host\nkind`: refused for a limit until then (ms), when the headers didn't say a window ran out. */
  const refusedUntil = new Map<string, number>();
  /** The windows already logged as used up, by `host\nresource\nresetAt`, so each is logged once. */
  const logged = new Set<string>();

  const resource = (host: string, kind: GithubApiKind) => resourceOf.get(`${host}\n${kind}`) ?? DEFAULT_RESOURCE[kind];

  /** The live window a request of this kind spends, or null when none was seen or it has reset. */
  const current = (host: string, kind: GithubApiKind): RateWindow | null => {
    const window = windows.get(`${host}\n${resource(host, kind)}`);
    return window && window.resetAt > now() ? window : null;
  };

  const logUsedUp = (host: string, window: RateWindow) => {
    const key = `${host}\n${window.resource}\n${window.resetAt}`;
    if (logged.has(key)) return;
    logged.add(key);
    const reset = clockTime(new Date(window.resetAt).toISOString());
    // The rest of `used` came from elsewhere on the same account: agents' own gh, scripts, other apps.
    log.warn(
      `[github] ${window.resource} limit used up on ${host} (${window.used}/${window.limit}, resets ${reset}); the board made ${window.boardCalls} of those calls`,
    );
  };

  return {
    record(rawHost, kind, headers) {
      const host = rawHost.toLowerCase();
      const limit = num(headers, "x-ratelimit-limit");
      const remaining = num(headers, "x-ratelimit-remaining");
      const reset = num(headers, "x-ratelimit-reset");
      if (limit === null || remaining === null || reset === null) return;
      const name = headers.get("x-ratelimit-resource") ?? DEFAULT_RESOURCE[kind];
      resourceOf.set(`${host}\n${kind}`, name);
      const key = `${host}\n${name}`;
      const resetAt = reset * 1000;
      const before = windows.get(key);
      // A new reset time is a new window: the board's count starts again.
      const boardCalls = before && before.resetAt === resetAt ? before.boardCalls + 1 : 1;
      const used = num(headers, "x-ratelimit-used") ?? limit - remaining;
      const window: RateWindow = { resource: name, limit, remaining, used, resetAt, boardCalls };
      windows.set(key, window);
      if (remaining <= 0) logUsedUp(host, window);
    },
    refused(rawHost, kind, resetAt) {
      const host = rawHost.toLowerCase();
      const window = current(host, kind);
      if (window && window.remaining <= 0) return;
      const until = resetAt ? Date.parse(resetAt) : NaN;
      if (Number.isFinite(until) && until > now()) refusedUntil.set(`${host}\n${kind}`, until);
    },
    exhausted(rawHost, kind) {
      const host = rawHost.toLowerCase();
      const window = current(host, kind);
      if (window && window.remaining <= 0) {
        return { resource: window.resource, resetAt: new Date(window.resetAt).toISOString() };
      }
      const until = refusedUntil.get(`${host}\n${kind}`);
      if (until === undefined) return null;
      if (until <= now()) {
        refusedUntil.delete(`${host}\n${kind}`);
        return null;
      }
      return { resource: resource(host, kind), resetAt: new Date(until).toISOString() };
    },
    low(rawHost, kind) {
      const window = current(rawHost.toLowerCase(), kind);
      return window !== null && window.limit > 0 && window.remaining < window.limit * LOW_WATER;
    },
    windows: (host) => [...windows.entries()].filter(([k]) => k.startsWith(`${host}\n`)).map(([, w]) => w),
  };
}
