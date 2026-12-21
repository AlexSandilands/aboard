import { rateLimitMessage, type GitHostAccount, type GitHostRateLimit } from "@repo/contracts";
import { z } from "zod";
import { GhError, type RunGh } from "./gh.ts";
import { GitHostError, type GitHostErrorReason } from "./gitHost.ts";
import type { GithubApiKind, GithubRateLimits } from "./githubRateLimits.ts";
import type { FetchFn } from "../t3/t3.ts";

const REQUEST_TIMEOUT_MS = 30_000;
/** How long a token is reused before `gh` is asked again, so a `gh auth switch` applies soon. */
const TOKEN_TTL_MS = 5 * 60_000;

/**
 * Where the GraphQL API for a host lives. github.com and GHE.com data residency serve it from an
 * `api.` subdomain; GitHub Enterprise Server serves it under `/api` on the instance itself.
 */
export function githubGraphqlUrl(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (normalized === "github.com") return "https://api.github.com/graphql";
  if (normalized.endsWith(".ghe.com")) return `https://api.${normalized}/graphql`;
  return `https://${normalized}/api/graphql`;
}

/** Where the REST API for a host lives, as for GraphQL: Enterprise Server serves it under `/api/v3`. */
export function githubRestUrl(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (normalized === "github.com") return "https://api.github.com";
  if (normalized.endsWith(".ghe.com")) return `https://api.${normalized}`;
  return `https://${normalized}/api/v3`;
}

export type GithubApiErrorKind =
  /** `gh` is not installed. */
  | "cli_missing"
  /** `gh` holds no login for the host. */
  | "not_signed_in"
  /** GitHub refused the token (401). */
  | "unauthorized"
  | "rate_limited"
  | "not_found"
  /** The request never got an answer: network, timeout. */
  | "request"
  /** GitHub answered with a failure, usually a GraphQL `errors` list. */
  | "response";

const REASONS: Record<GithubApiErrorKind, GitHostErrorReason> = {
  cli_missing: "missing-tool",
  not_signed_in: "unauthenticated",
  unauthorized: "unauthenticated",
  rate_limited: "rate-limited",
  not_found: "not-found",
  request: "transient",
  response: "failed",
};

/** A GitHub failure whose message is safe to show: GitHub's own words, never a token. */
export class GithubApiError extends GitHostError {
  constructor(
    readonly kind: GithubApiErrorKind,
    host: string,
    message: string,
    resetAt: string | null = null,
  ) {
    super(REASONS[kind], host, message, resetAt);
    this.name = "GithubApiError";
  }
}

// ── Tokens ───────────────────────────────────────────────────────────────

export interface GithubTokens {
  /**
   * A token for a call to the host about `repo` (`owner/name`, or null where none applies): the one `gh` holds for the
   * host, or a cloud server's app token for that repository (githubApp.ts). Never log it or send it to the web app.
   */
  get(host: string, repo: string | null): Promise<{ token: string; cached: boolean }>;
  /** Forgets the token, after GitHub refused it. */
  clear(host: string, repo: string | null): void;
}

/** What a call is about: its host, and the repository (`owner/name`) it reads or writes, which an app token is for. */
export interface GithubAt {
  host: string;
  /** Null only for a call about no repository; an app token refuses it. */
  repo: string | null;
}

export const ghRefused = (host: string) =>
  `GitHub refused the credential for ${host}: run \`gh auth login --hostname ${host}\``;

/** Asks `gh auth token --hostname <host>` and keeps the answer in memory for a few minutes. */
export function createGhTokens(deps: { runGh: RunGh; now?: () => number }): GithubTokens {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { token: string; expiresAt: number }>();
  return {
    async get(host) {
      const key = host.toLowerCase();
      const hit = cache.get(key);
      if (hit && hit.expiresAt > now()) return { token: hit.token, cached: true };
      let stdout: string;
      try {
        stdout = await deps.runGh(["auth", "token", "--hostname", key], {
          timeoutMs: 15_000,
        });
      } catch (error) {
        if (error instanceof GhError && error.notFound) {
          throw new GithubApiError("cli_missing", key, "GitHub CLI (gh) is not installed");
        }
        throw new GithubApiError(
          "not_signed_in",
          key,
          `Not signed in to ${key}: run \`gh auth login --hostname ${key}\``,
        );
      }
      const token = stdout.trim();
      if (!token) {
        throw new GithubApiError(
          "not_signed_in",
          key,
          `Not signed in to ${key}: run \`gh auth login --hostname ${key}\``,
        );
      }
      cache.set(key, { token, expiresAt: now() + TOKEN_TTL_MS });
      return { token, cached: false };
    },
    clear(host) {
      cache.delete(host.toLowerCase());
    },
  };
}

// ── Auth status ──────────────────────────────────────────────────────────

const AuthStatusJson = z.object({
  hosts: z.record(
    z.string(),
    z.array(
      z
        .object({
          state: z.string(),
          active: z.boolean().optional(),
          host: z.string().optional(),
          login: z.string().optional(),
          error: z.string().optional(),
        })
        .loose(),
    ),
  ),
});

/** What GitHub answers a token whose API limit ran out (`HTTP 403: API rate limit exceeded for user ID …`). */
const RATE_LIMIT_TEXT = /rate limit/i;

/**
 * How a failed check starts when the host judged the login (`HTTP 401: Bad credentials`, `HTTP 403: API rate limit …`).
 * Any other error means the host couldn't: gh never reached it (`dial tcp …: connection refused`, a DNS failure), or it
 * answered with a 5xx (an outage), which says nothing about the token.
 */
const HTTP_VERDICT = /^HTTP 4\d\d\b/;

/**
 * One host from `gh auth status`: `rateLimited` when its login failed only on the API's rate limit; `unreachable` when gh
 * couldn't reach the host to check it (the network is down).
 */
export type GhAuthAccount = GitHostAccount & { rateLimited: boolean };

type AuthEntry = { state: string; error?: string | undefined };

function isUnreachable(a: AuthEntry): boolean {
  if (a.state === "success") return false;
  if (a.state === "timeout") return true;
  const error = a.error?.trim() ?? "";
  return error !== "" && !HTTP_VERDICT.test(error);
}

/**
 * Parses `gh auth status --json hosts` into one entry per host: its active account, whatever its state, as that is whose
 * token `gh auth token` gives out. Only where gh marks none active is it the account in the best state. A login gh
 * couldn't check for want of a network still counts as signed in, marked unreachable: the host never said it was bad,
 * and treating it as signed out would lock GitHub out until the next check. Null when the output isn't that shape, as
 * from a `gh` too old for `--json`.
 */
export function parseGhAuthStatus(stdout: string): GhAuthAccount[] | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = AuthStatusJson.safeParse(json);
  if (!parsed.success) return null;
  return Object.entries(parsed.data.hosts).map(([host, listed]) => {
    const active = listed.filter((a) => a.active);
    const accounts = active.length > 0 ? active : listed;
    const signedIn = accounts.filter((a) => a.state === "success");
    // gh checks a login by asking the API, so a used-up limit makes it call the token invalid.
    const limited = accounts.filter((a) => a.state !== "success" && RATE_LIMIT_TEXT.test(a.error ?? ""));
    const unreachable = accounts.filter(isUnreachable);
    const account = signedIn[0] ?? limited[0] ?? unreachable[0] ?? accounts[0];
    const rateLimited = signedIn.length === 0 && limited.length > 0;
    const offline = signedIn.length === 0 && !rateLimited && unreachable.length > 0;
    return {
      host: host.toLowerCase(),
      login: account?.login ?? null,
      authenticated: signedIn.length > 0 || offline,
      rateLimited,
      ...(offline ? { unreachable: true } : {}),
    };
  });
}

const RateLimitJson = z.object({
  resources: z.record(
    z.string(),
    z.object({ limit: z.number(), remaining: z.number(), reset: z.number(), used: z.number().optional() }).loose(),
  ),
});

/**
 * The used-up limit in `gh api rate_limit` output (core first, else the one that resets last), or null when none is
 * used up at `now`. Throws when the output isn't that shape.
 */
export function parseGhRateLimit(stdout: string, now: number): GitHostRateLimit | null {
  const parsed = RateLimitJson.parse(JSON.parse(stdout));
  const out = Object.entries(parsed.resources)
    .filter(([, r]) => r.remaining <= 0 && r.reset * 1000 > now)
    .sort(([a, x], [b, y]) => Number(b === "core") - Number(a === "core") || y.reset - x.reset);
  const [resource, r] = out[0] ?? [];
  return resource && r ? { resource, resetAt: new Date(r.reset * 1000).toISOString() } : null;
}

// ── GraphQL ──────────────────────────────────────────────────────────────

const GraphqlBody = z
  .object({
    data: z.unknown().optional(),
    errors: z
      .array(
        z
          .object({
            type: z.string().optional(),
            message: z.string().optional(),
            path: z.array(z.union([z.string(), z.number()])).optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

/** One entry of a GraphQL `errors` list. `path` names the field that failed, such as an alias. */
export interface GraphqlError {
  type?: string | undefined;
  message?: string | undefined;
  path?: Array<string | number> | undefined;
}

/** For a write the caller may still call off. */
export interface SendOptions {
  /**
   * Run after the token is in hand, immediately before each send (the first, and the retry after a cached token is
   * refused): throws, as the caller's own error, to send nothing more.
   */
  beforeSend?: (() => void) | undefined;
}

export interface GithubApi {
  /** Sends one GraphQL document to the host and resolves its `data`. Throws GithubApiError. */
  graphql(at: GithubAt, query: string, variables?: Record<string, unknown>, opts?: SendOptions): Promise<unknown>;
  /**
   * Like `graphql`, but a batch of aliased fields can partly fail: GitHub answers the rest in `data`
   * and lists the failures in `errors`. Throws only when nothing came back, or on a rate limit.
   */
  graphqlBatch(
    at: GithubAt,
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<{ data: unknown; errors: GraphqlError[] }>;
  /**
   * One REST request, for what GraphQL doesn't serve (a PR's file patches, CI runs). `path` starts with `/` and may
   * carry a query. A GET by default; `method: "POST"` sends no body (a rerun). Resolves the JSON body, or with
   * `text`, the answer as text (a job's log, which GitHub serves through a redirect). Throws GithubApiError.
   */
  rest(at: GithubAt, path: string, opts?: RestOptions): Promise<unknown>;
}

export interface RestOptions {
  method?: "GET" | "POST";
  /** Resolve the body as text instead of parsing it as JSON. */
  text?: boolean;
}

/** What a request needs of the login it goes out with. */
export interface GithubApiLogin {
  tokens: GithubTokens;
  /** Where each answer's rate-limit headers go; a request its limit would refuse isn't sent. */
  rateLimits?: GithubRateLimits;
  /** What a refused token tells the user to do; running `gh auth login` unless set. */
  refusedMessage?(host: string): string;
}

export function createGithubApi(deps: {
  /**
   * The login in use. Asked once for each request and kept to its end, its retry included: the login may change
   * meanwhile (githubLogins.ts), and one login's token or limits must not be counted as the other's.
   */
  login: () => GithubApiLogin;
  fetch?: FetchFn;
  timeoutMs?: number;
}): GithubApi {
  const fetchFn: FetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;

  /** Refuses here what GitHub would refuse anyway, until the limit resets: it would only count as another call. */
  const checkLimit = (login: GithubApiLogin, host: string, kind: GithubApiKind) => {
    const hit = login.rateLimits?.exhausted(host, kind);
    if (hit) throw new GithubApiError("rate_limited", host, rateLimitMessage("GitHub", host, hit.resetAt), hit.resetAt);
  };

  /** Classifies an answer, noting a rate limit it reports so the next request isn't sent. */
  const classified = <T>(login: GithubApiLogin, host: string, kind: GithubApiKind, fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof GithubApiError && error.kind === "rate_limited") {
        login.rateLimits?.refused(host, kind, error.resetAt);
      }
      throw error;
    }
  };

  const send = async (
    host: string,
    token: string,
    body: string | null,
    restPath?: string,
    method: "GET" | "POST" = "GET",
  ): Promise<Response> => {
    try {
      return await fetchFn(
        restPath === undefined ? githubGraphqlUrl(host) : `${githubRestUrl(host)}${restPath}`,
        body === null
          ? {
              method,
              headers: { authorization: `bearer ${token}`, accept: "application/vnd.github+json" },
              signal: AbortSignal.timeout(timeoutMs),
            }
          : {
              method: "POST",
              headers: {
                authorization: `bearer ${token}`,
                "content-type": "application/json",
                accept: "application/json",
              },
              body,
              signal: AbortSignal.timeout(timeoutMs),
            },
      );
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new GithubApiError(
        "request",
        host,
        timedOut ? `GitHub at ${host} timed out` : `Could not reach GitHub at ${host}`,
      );
    }
  };

  /** Sends with the call's token, asking for it again once when a cached token is refused. */
  const authorized = async (
    login: GithubApiLogin,
    host: string,
    repo: string | null,
    body: string | null,
    restPath?: string,
    method?: "GET" | "POST",
    beforeSend?: () => void,
  ): Promise<Response> => {
    const kind: GithubApiKind = restPath === undefined ? "graphql" : "rest";
    checkLimit(login, host, kind);
    let { token, cached } = await login.tokens.get(host, repo);
    beforeSend?.();
    let response = await send(host, token, body, restPath, method);
    login.rateLimits?.record(host, kind, response.headers);
    // A cached token may have been revoked or switched since; ask once more before failing.
    if (response.status === 401 && cached) {
      login.tokens.clear(host, repo);
      ({ token, cached } = await login.tokens.get(host, repo));
      // The token was awaited: the caller's word may have changed since the first send.
      beforeSend?.();
      response = await send(host, token, body, restPath, method);
      login.rateLimits?.record(host, kind, response.headers);
    }
    if (response.status === 401) {
      login.tokens.clear(host, repo);
      throw new GithubApiError("unauthorized", host, login.refusedMessage?.(host) ?? ghRefused(host));
    }
    return response;
  };

  const request = async (
    at: GithubAt,
    query: string,
    variables: Record<string, unknown>,
    partial: boolean,
    beforeSend?: () => void,
  ): Promise<{ data: unknown; errors: GraphqlError[] }> => {
    const host = at.host.toLowerCase();
    const login = deps.login();
    const response = await authorized(
      login,
      host,
      at.repo,
      JSON.stringify({ query, variables }),
      undefined,
      undefined,
      beforeSend,
    );
    const text = await response.text();
    return classified(login, host, "graphql", () =>
      classifyGraphqlResponse(host, response.status, response.headers, text, partial),
    );
  };

  return {
    graphql: async (at, query, variables = {}, opts = {}) =>
      (await request(at, query, variables, false, opts.beforeSend)).data,
    graphqlBatch: (at, query, variables = {}) => request(at, query, variables, true),
    async rest(at, path, opts = {}) {
      const host = at.host.toLowerCase();
      const login = deps.login();
      const response = await authorized(login, host, at.repo, null, path, opts.method);
      const text = await response.text();
      return classified(login, host, "rest", () =>
        opts.text
          ? classifyRestText(host, response.status, response.headers, text)
          : classifyRestResponse(host, response.status, response.headers, text),
      );
    },
  };
}

/** How long a secondary limit that said nothing of when to come back is waited out (GitHub: "at least a minute"). */
export const SECONDARY_LIMIT_WAIT_MS = 60_000;

/**
 * When a refused request may go again, from the answer's headers, as GitHub's guidance has it: `retry-after` (seconds)
 * when sent; else `x-ratelimit-reset` (epoch seconds) when the primary limit is the one used up (`remaining` 0); else
 * it was a secondary limit, and a minute is waited (SECONDARY_LIMIT_WAIT_MS). Null when the answer has no rate-limit
 * headers at all.
 */
export function rateLimitResetAt(headers: Headers, now = Date.now()): string | null {
  const after = Number(headers.get("retry-after") ?? NaN);
  if (Number.isFinite(after) && after >= 0) return new Date(now + after * 1000).toISOString();
  const reset = Number(headers.get("x-ratelimit-reset") ?? NaN);
  const remaining = headers.get("x-ratelimit-remaining");
  if (remaining === "0" && Number.isFinite(reset) && reset > 0) return new Date(reset * 1000).toISOString();
  // The primary window still has calls left (or wasn't named): a secondary limit, which a pause gets past.
  if (remaining !== null || Number.isFinite(reset)) return new Date(now + SECONDARY_LIMIT_WAIT_MS).toISOString();
  return null;
}

const rateLimited = (host: string, headers: Headers): GithubApiError => {
  const resetAt = rateLimitResetAt(headers);
  return new GithubApiError("rate_limited", host, rateLimitMessage("GitHub", host, resetAt), resetAt);
};

/**
 * GitHub reports a failed GraphQL document with HTTP 200 and an `errors` list, so the body is read
 * for errors as well as the status. With `partial`, data that came back alongside errors is returned
 * with them, for batches whose items fail one by one.
 */
export function classifyGraphqlResponse(
  host: string,
  status: number,
  headers: Headers,
  text: string,
  partial = false,
): { data: unknown; errors: GraphqlError[] } {
  let body: z.infer<typeof GraphqlBody> | null = null;
  try {
    const parsed = GraphqlBody.safeParse(JSON.parse(text));
    if (parsed.success) body = parsed.data;
  } catch {
    // Not JSON: an HTML error page instead of the API's answer.
  }
  const errors = body?.errors && body.errors.length > 0 ? body.errors : null;
  const messages = errors?.flatMap((e) => (e.message ? [e.message] : [])) ?? [];
  const remainingZero = headers.get("x-ratelimit-remaining") === "0";
  if (
    status === 429 ||
    (status === 403 && (remainingZero || headers.has("retry-after") || /rate limit/i.test(text))) ||
    (errors && (remainingZero || errors.some((e) => e.type === "RATE_LIMITED"))) ||
    messages.some((m) => /rate limit (already )?exceeded/i.test(m))
  ) {
    throw rateLimited(host, headers);
  }
  const hasData = body?.data !== undefined && body.data !== null;
  if (partial && hasData && status >= 200 && status < 300) return { data: body!.data, errors: errors ?? [] };
  if (status === 404 || (errors && errors.every((e) => e.type === "NOT_FOUND"))) {
    throw new GithubApiError(
      "not_found",
      host,
      messages[0] ?? "GitHub could not find it, or the signed-in account cannot see it",
    );
  }
  if (errors) {
    throw new GithubApiError("response", host, messages.length > 0 ? messages.join("; ") : "GitHub returned an error");
  }
  if (status < 200 || status >= 300 || !body) {
    throw new GithubApiError("response", host, `GitHub at ${host} returned HTTP ${status}`);
  }
  return { data: body.data, errors: [] };
}

/**
 * A REST answer's text (a log), or the GithubApiError its status means. An error answer is still JSON, so it is read
 * as one; a success is the text as served, empty for a write that answers with no body.
 */
function classifyRestText(host: string, status: number, headers: Headers, text: string): string {
  if (status >= 200 && status < 300) return text;
  classifyRestResponse(host, status, headers, text);
  throw new GithubApiError("response", host, `GitHub at ${host} returned HTTP ${status}`);
}

/** A REST answer's JSON body, or the GithubApiError its status means. */
export function classifyRestResponse(host: string, status: number, headers: Headers, text: string): unknown {
  let body: unknown = undefined;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: an HTML error page instead of the API's answer.
  }
  const message =
    body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string"
      ? (body as { message: string }).message
      : null;
  if (
    status === 429 ||
    (status === 403 &&
      (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || /rate limit/i.test(text)))
  ) {
    throw rateLimited(host, headers);
  }
  if (status === 404) {
    throw new GithubApiError(
      "not_found",
      host,
      message ?? "GitHub could not find it, or the signed-in account cannot see it",
    );
  }
  if (status < 200 || status >= 300 || body === undefined) {
    throw new GithubApiError("response", host, message ?? `GitHub at ${host} returned HTTP ${status}`);
  }
  return body;
}
