import { readFileSync } from "node:fs";
import { clockTime } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import { GhError, type RunGh } from "./gh.ts";
import {
  classifyGraphqlResponse,
  classifyRestResponse,
  createGhTokens,
  createGithubApi,
  GithubApiError,
  githubGraphqlUrl,
  parseGhAuthStatus,
  parseGhRateLimit,
  rateLimitResetAt,
  SECONDARY_LIMIT_WAIT_MS,
  type GithubTokens,
} from "./githubApi.ts";
import { isTransientHostError, rateLimitOf, toAppError } from "./gitHost.ts";
import { createGithubRateLimits } from "./githubRateLimits.ts";
import type { FetchFn } from "../t3/t3.ts";

// Built at runtime so no token-shaped literal sits in the source.
const fakeToken = (n: number) => ["fake", "credential", String(n)].join("-");

function fakeGh(tokens: string[]) {
  const calls: string[][] = [];
  const runGh: RunGh = async (args) => {
    calls.push(args);
    const next = tokens.shift();
    if (next === undefined) throw new GhError("no oauth token found", false);
    return `${next}\n`;
  };
  return { runGh, calls };
}

function fakeFetch(handler: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  const fetch: FetchFn = async (url, init = {}) => {
    calls.push({
      url,
      auth: new Headers(init.headers).get("authorization"),
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
    });
    return handler(url, init);
  };
  return { fetch, calls };
}

/** A login that is one account's, as a machine's `gh` is. */
const signedIn = (tokens: GithubTokens) => {
  const login = { tokens };
  return () => login;
};

const caught = async (promise: Promise<unknown>): Promise<GithubApiError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GithubApiError) return error;
    throw error;
  }
  throw new Error("expected a GithubApiError");
};

describe("githubGraphqlUrl", () => {
  it("maps github.com, GHE.com and Enterprise Server hosts", () => {
    expect(githubGraphqlUrl("github.com")).toBe("https://api.github.com/graphql");
    expect(githubGraphqlUrl("GitHub.com")).toBe("https://api.github.com/graphql");
    expect(githubGraphqlUrl("example.ghe.com")).toBe("https://api.example.ghe.com/graphql");
    expect(githubGraphqlUrl("git.example.org")).toBe("https://git.example.org/api/graphql");
  });
});

describe("createGhTokens", () => {
  it("asks gh per host, caches for a few minutes, and forgets on clear", async () => {
    let now = 0;
    const gh = fakeGh([fakeToken(1), fakeToken(2), fakeToken(3)]);
    const tokens = createGhTokens({ runGh: gh.runGh, now: () => now });
    expect(await tokens.get("GitHub.com", null)).toEqual({ token: fakeToken(1), cached: false });
    expect(await tokens.get("github.com", null)).toEqual({ token: fakeToken(1), cached: true });
    expect(gh.calls).toEqual([["auth", "token", "--hostname", "github.com"]]);
    now = 6 * 60_000;
    expect(await tokens.get("github.com", null)).toEqual({ token: fakeToken(2), cached: false });
    tokens.clear("github.com", null);
    expect(await tokens.get("github.com", null)).toEqual({ token: fakeToken(3), cached: false });
  });

  it("reports a host with no login, and gh missing", async () => {
    const signedOut = createGhTokens({ runGh: fakeGh([]).runGh });
    expect(await caught(signedOut.get("ghe.example.com", null))).toMatchObject({
      kind: "not_signed_in",
      message: expect.stringContaining("gh auth login --hostname ghe.example.com"),
    });
    const missing = createGhTokens({
      runGh: async () => {
        throw new GhError("gh CLI not found", true);
      },
    });
    expect(await caught(missing.get("github.com", null))).toMatchObject({ kind: "cli_missing" });
    const empty = createGhTokens({ runGh: fakeGh(["  "]).runGh });
    expect(await caught(empty.get("github.com", null))).toMatchObject({ kind: "not_signed_in" });
  });
});

describe("parseGhAuthStatus", () => {
  it("reports each host's active or first signed-in account", () => {
    const stdout = JSON.stringify({
      hosts: {
        "github.com": [
          { state: "success", active: false, host: "github.com", login: "old" },
          { state: "success", active: true, host: "github.com", login: "me" },
        ],
        "GHE.Example.com": [
          {
            state: "error",
            active: true,
            host: "ghe.example.com",
            login: "work",
            error: "HTTP 401: Bad credentials (https://api.ghe.example.com/)",
          },
        ],
      },
    });
    expect(parseGhAuthStatus(stdout)).toEqual([
      { host: "github.com", login: "me", authenticated: true, rateLimited: false },
      { host: "ghe.example.com", login: "work", authenticated: false, rateLimited: false },
    ]);
  });

  it("marks a host whose only login failed on the API's rate limit, not as signed in", () => {
    const stdout = readFileSync(new URL("../fixtures/gh/auth-status-rate-limited.json", import.meta.url), "utf8");
    expect(parseGhAuthStatus(stdout)).toEqual([
      { host: "github.com", login: "octo", authenticated: false, rateLimited: true },
    ]);
  });

  it("keeps a login gh couldn't check for want of a network signed in, marked unreachable", () => {
    const stdout = readFileSync(new URL("../fixtures/gh/auth-status-unreachable.json", import.meta.url), "utf8");
    expect(parseGhAuthStatus(stdout)).toEqual([
      { host: "github.com", login: "octo", authenticated: true, rateLimited: false, unreachable: true },
    ]);
  });

  it("treats a timed-out check or a 5xx as unreachable, and an error with no text as signed out", () => {
    const stdout = JSON.stringify({
      hosts: {
        "github.com": [{ state: "timeout", active: true, login: "me" }],
        "ghe.example.com": [{ state: "error", active: true, login: "work" }],
        "down.ghe.com": [{ state: "error", active: true, login: "ops", error: "HTTP 502: Bad Gateway" }],
      },
    });
    expect(parseGhAuthStatus(stdout)).toEqual([
      { host: "github.com", login: "me", authenticated: true, rateLimited: false, unreachable: true },
      { host: "ghe.example.com", login: "work", authenticated: false, rateLimited: false },
      { host: "down.ghe.com", login: "ops", authenticated: true, rateLimited: false, unreachable: true },
    ]);
  });

  it.each([
    ["rate-limited", "HTTP 403: API rate limit exceeded", { authenticated: false, rateLimited: true }],
    ["expired", "HTTP 401: Bad credentials", { authenticated: false, rateLimited: false }],
    ["unreachable", "dial tcp: no such host", { authenticated: true, rateLimited: false, unreachable: true }],
  ])("goes by the active account, whose token gh gives out, when it is %s and another works", (_, error, state) => {
    const stdout = JSON.stringify({
      hosts: {
        "github.com": [
          { state: "success", active: false, login: "before" },
          { state: "error", active: true, login: "now", error },
        ],
      },
    });
    expect(parseGhAuthStatus(stdout)).toEqual([{ host: "github.com", login: "now", ...state }]);
  });

  it("prefers a working login, then a rate-limited one, over an unreachable one, when gh marks none active", () => {
    const offline = {
      state: "error",
      login: "away",
      error: "dial tcp: lookup api.github.com: no such host",
    };
    const stdout = JSON.stringify({
      hosts: {
        "github.com": [offline, { state: "success", login: "me" }],
        "ghe.example.com": [offline, { state: "error", login: "limited", error: "HTTP 403: API rate limit exceeded" }],
      },
    });
    expect(parseGhAuthStatus(stdout)).toEqual([
      { host: "github.com", login: "me", authenticated: true, rateLimited: false },
      { host: "ghe.example.com", login: "limited", authenticated: false, rateLimited: true },
    ]);
  });

  it("returns null for output that isn't the JSON shape", () => {
    expect(parseGhAuthStatus("github.com\n  ✓ Logged in to github.com")).toBeNull();
    expect(parseGhAuthStatus(JSON.stringify({ nope: 1 }))).toBeNull();
    expect(parseGhAuthStatus("")).toBeNull();
  });
});

describe("parseGhRateLimit", () => {
  const stdout = readFileSync(new URL("../fixtures/gh/rate-limit.json", import.meta.url), "utf8");

  it("reads the used-up limit and when it resets", () => {
    expect(parseGhRateLimit(stdout, Date.parse("2026-11-28T19:30:00Z"))).toEqual({
      resource: "core",
      resetAt: "2026-11-28T19:54:00.000Z",
    });
  });

  it("is null once the reset has passed, and throws on output that isn't the shape", () => {
    expect(parseGhRateLimit(stdout, Date.parse("2026-11-28T19:55:00Z"))).toBeNull();
    expect(() => parseGhRateLimit("{}", 0)).toThrow(/resources/);
  });
});

describe("rateLimitOf", () => {
  it("finds a rate limit through an AppError and an error's cause, and nothing else", () => {
    const hit = new GithubApiError("rate_limited", "github.com", "limited", "2026-11-28T19:54:00.000Z");
    const app = toAppError(hit, "Could not read: ");
    expect(app).toMatchObject({ code: "CONFLICT", message: "Could not read: limited" });
    expect(rateLimitOf(app)).toEqual({ host: "github.com", resetAt: "2026-11-28T19:54:00.000Z" });
    expect(rateLimitOf(new Error("after 3 tries", { cause: app }))).toEqual(rateLimitOf(hit));
    expect(rateLimitOf(new GithubApiError("request", "github.com", "rate limit"))).toBeNull();
    expect(rateLimitOf(new AppError("VALIDATION", "API rate limit"))).toBeNull();
    expect(toAppError(new Error("boom"))).toMatchObject({ code: "VALIDATION", message: "boom" });
  });
});

describe("createGithubApi and the rate limits", () => {
  it("records each answer's limit and doesn't send what a used-up limit would refuse", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 1800;
    const limitHeaders = (remaining: number) => ({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": String(remaining),
      "x-ratelimit-reset": String(reset),
      "x-ratelimit-resource": "core",
    });
    let remaining = 1;
    const net = fakeFetch(() =>
      remaining > 0
        ? Response.json({ ok: true }, { headers: limitHeaders(--remaining) })
        : Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: limitHeaders(0) }),
    );
    const warnings: string[] = [];
    const rateLimits = createGithubRateLimits({ log: { warn: (m: string) => void warnings.push(m) } });
    const login = { tokens: createGhTokens({ runGh: fakeGh([fakeToken(1)]).runGh }), rateLimits };
    const api = createGithubApi({ login: () => login, fetch: net.fetch });
    expect(await api.rest({ host: "github.com", repo: "o/r" }, "/repos/o/r")).toEqual({ ok: true });
    expect(warnings).toHaveLength(1);
    const refused = await api.rest({ host: "github.com", repo: "o/r" }, "/repos/o/r").catch((e: unknown) => e);
    expect(refused).toMatchObject({ kind: "rate_limited", resetAt: new Date(reset * 1000).toISOString() });
    // Only the first went out; GraphQL has its own limit and still goes.
    expect(net.calls).toHaveLength(1);
    await api.graphql({ host: "github.com", repo: "o/r" }, "{ viewer { login } }").catch(() => null);
    expect(net.calls).toHaveLength(2);
  });
});

describe("createGithubApi", () => {
  it("posts the query with the host's token and returns data", async () => {
    const net = fakeFetch(() => Response.json({ data: { viewer: { login: "me" } } }));
    const api = createGithubApi({
      login: signedIn(createGhTokens({ runGh: fakeGh([fakeToken(7)]).runGh })),
      fetch: net.fetch,
    });
    expect(await api.graphql({ host: "ghe.example.com", repo: "o/r" }, "query Q($a: Int!) { x }", { a: 1 })).toEqual({
      viewer: { login: "me" },
    });
    expect(net.calls).toEqual([
      {
        url: "https://ghe.example.com/api/graphql",
        auth: `bearer ${fakeToken(7)}`,
        body: { query: "query Q($a: Int!) { x }", variables: { a: 1 } },
      },
    ]);
  });

  it("fails at once when a fresh token is refused", async () => {
    let calls = 0;
    const gh = fakeGh([fakeToken(1), fakeToken(2)]);
    const net = fakeFetch((_url, init) => {
      calls += 1;
      const auth = new Headers(init.headers).get("authorization");
      return auth === `bearer ${fakeToken(2)}`
        ? Response.json({ data: { ok: true } })
        : new Response("", { status: 401 });
    });
    const api = createGithubApi({ login: signedIn(createGhTokens({ runGh: gh.runGh })), fetch: net.fetch });
    // The first request has a fresh token: a 401 for it is final.
    expect(await caught(api.graphql({ host: "github.com", repo: "o/r" }, "q"))).toMatchObject({ kind: "unauthorized" });
    expect(await api.graphql({ host: "github.com", repo: "o/r" }, "q")).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("retries a refused cached token with a fresh one", async () => {
    const gh = fakeGh([fakeToken(1), fakeToken(2)]);
    let refuse = false;
    const net = fakeFetch((_url, init) => {
      const auth = new Headers(init.headers).get("authorization");
      if (refuse && auth === `bearer ${fakeToken(1)}`) return new Response("", { status: 401 });
      return Response.json({ data: { auth } });
    });
    const api = createGithubApi({ login: signedIn(createGhTokens({ runGh: gh.runGh })), fetch: net.fetch });
    await api.graphql({ host: "github.com", repo: "o/r" }, "q");
    refuse = true;
    expect(await api.graphql({ host: "github.com", repo: "o/r" }, "q")).toEqual({ auth: `bearer ${fakeToken(2)}` });
  });

  it("asks the caller just before each send, the retry after a refused cached token too, and sends nothing it refuses", async () => {
    const gh = fakeGh([fakeToken(1), fakeToken(2)]);
    let refuse = false;
    let sends = 0;
    const net = fakeFetch((_url, init) => {
      sends += 1;
      const auth = new Headers(init.headers).get("authorization");
      if (refuse && auth === `bearer ${fakeToken(1)}`) return new Response("", { status: 401 });
      return Response.json({ data: { ok: true } });
    });
    const api = createGithubApi({ login: signedIn(createGhTokens({ runGh: gh.runGh })), fetch: net.fetch });
    await api.graphql({ host: "github.com", repo: "o/r" }, "q");
    refuse = true;
    sends = 0;
    const asked: number[] = [];
    const stop = new Error("the owner switched it off");
    const beforeSend = () => {
      asked.push(sends);
      // The cached token's send goes and is refused; the retry with a fresh token is not sent.
      if (asked.length > 1) throw stop;
    };
    await expect(api.graphql({ host: "github.com", repo: "o/r" }, "mutation M { x }", {}, { beforeSend })).rejects.toBe(
      stop,
    );
    expect(asked).toEqual([0, 1]);
    expect(sends).toBe(1);
  });

  it.each([
    { lookup: 1, sent: 0 },
    { lookup: 2, sent: 1 },
  ])(
    "asks the caller after token lookup $lookup, so a change during it sends nothing more ($sent sent)",
    async ({ lookup, sent }) => {
      let allowed = true;
      let lookups = 0;
      // The change comes inside the lookup, after it has yielded: the last await before the send.
      const tokens: GithubTokens = {
        get: async () => {
          lookups += 1;
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (lookups === lookup) allowed = false;
          return { token: fakeToken(lookups), cached: lookups === 1 };
        },
        clear: () => {},
      };
      let sends = 0;
      const net = fakeFetch(() => {
        sends += 1;
        // The cached token is refused, so a second lookup and a retry follow.
        return new Response("", { status: 401 });
      });
      const api = createGithubApi({ login: signedIn(tokens), fetch: net.fetch });
      const stop = new Error("the owner switched it off");
      const beforeSend = () => {
        if (!allowed) throw stop;
      };
      await expect(
        api.graphql({ host: "github.com", repo: "o/r" }, "mutation M { x }", {}, { beforeSend }),
      ).rejects.toBe(stop);
      expect(lookups).toBe(lookup);
      expect(sends).toBe(sent);
    },
  );

  it("sends a REST POST with no body and reads a text answer, failing on an error status", async () => {
    const methods: string[] = [];
    const api = createGithubApi({
      login: signedIn(createGhTokens({ runGh: fakeGh([fakeToken(1)]).runGh })),
      fetch: async (url, init = {}) => {
        methods.push(`${init.method} ${new URL(url).pathname}`);
        if (url.endsWith("/logs")) return new Response("line one\nline two", { status: 200 });
        if (url.endsWith("/runs/7/rerun-failed-jobs")) return new Response(null, { status: 201 });
        return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
      },
    });
    expect(await api.rest({ host: "github.com", repo: "o/r" }, "/repos/a/b/actions/jobs/9/logs", { text: true })).toBe(
      "line one\nline two",
    );
    expect(
      await api.rest({ host: "github.com", repo: "o/r" }, "/repos/a/b/actions/runs/7/rerun-failed-jobs", {
        method: "POST",
        text: true,
      }),
    ).toBe("");
    expect(
      await caught(
        api.rest({ host: "github.com", repo: "o/r" }, "/repos/a/b/actions/runs/8/rerun-failed-jobs", {
          method: "POST",
          text: true,
        }),
      ),
    ).toMatchObject({
      message: "Resource not accessible by integration",
    });
    expect(methods).toEqual([
      "GET /repos/a/b/actions/jobs/9/logs",
      "POST /repos/a/b/actions/runs/7/rerun-failed-jobs",
      "POST /repos/a/b/actions/runs/8/rerun-failed-jobs",
    ]);
  });

  it("turns a network failure into a request error", async () => {
    const api = createGithubApi({
      login: signedIn(createGhTokens({ runGh: fakeGh([fakeToken(1)]).runGh })),
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await caught(api.graphql({ host: "github.com", repo: "o/r" }, "q"))).toMatchObject({ kind: "request" });
  });

  it("returns partial data with its errors for a batch", async () => {
    const api = createGithubApi({
      login: signedIn(createGhTokens({ runGh: fakeGh([fakeToken(1)]).runGh })),
      fetch: async () =>
        Response.json({
          data: { repository: { pr0: { title: "ok" }, pr1: null } },
          errors: [{ type: "NOT_FOUND", path: ["repository", "pr1"], message: "Could not resolve" }],
        }),
    });
    expect(await api.graphqlBatch({ host: "github.com", repo: "o/r" }, "q")).toEqual({
      data: { repository: { pr0: { title: "ok" }, pr1: null } },
      errors: [{ type: "NOT_FOUND", path: ["repository", "pr1"], message: "Could not resolve" }],
    });
  });
});

describe("classifyGraphqlResponse", () => {
  const headers = (init: Record<string, string> = {}) => new Headers(init);
  const kindOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      return error instanceof GithubApiError ? error.kind : "other";
    }
    return "ok";
  };

  it("detects rate limits", () => {
    expect(kindOf(() => classifyGraphqlResponse("github.com", 429, headers(), ""))).toBe("rate_limited");
    expect(
      kindOf(() => classifyGraphqlResponse("github.com", 403, headers({ "x-ratelimit-remaining": "0" }), "{}")),
    ).toBe("rate_limited");
    expect(kindOf(() => classifyGraphqlResponse("github.com", 403, headers(), "secondary rate limit"))).toBe(
      "rate_limited",
    );
    expect(
      kindOf(() =>
        classifyGraphqlResponse("github.com", 200, headers(), JSON.stringify({ errors: [{ type: "RATE_LIMITED" }] })),
      ),
    ).toBe("rate_limited");
    expect(
      kindOf(() =>
        classifyGraphqlResponse(
          "github.com",
          200,
          headers(),
          JSON.stringify({ errors: [{ message: "API rate limit already exceeded for user" }] }),
        ),
      ),
    ).toBe("rate_limited");
  });

  it("says when a used-up limit resets, from x-ratelimit-reset or retry-after", () => {
    const reset = Date.parse("2026-11-28T19:54:00Z") / 1000;
    const thrown = (fn: () => unknown): GithubApiError => {
      try {
        fn();
      } catch (error) {
        if (error instanceof GithubApiError) return error;
      }
      throw new Error("expected a GithubApiError");
    };
    const primary = thrown(() =>
      classifyRestResponse(
        "github.com",
        403,
        headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }),
        JSON.stringify({ message: "API rate limit exceeded for user ID 1." }),
      ),
    );
    expect(primary).toMatchObject({
      kind: "rate_limited",
      reason: "rate-limited",
      resetAt: "2026-11-28T19:54:00.000Z",
    });
    expect(primary.message).toBe(
      `GitHub API rate limit reached on github.com, resets at ${clockTime(primary.resetAt!)}`,
    );
    expect(rateLimitOf(primary)).toEqual({ host: "github.com", resetAt: "2026-11-28T19:54:00.000Z" });

    const now = Date.parse("2026-11-28T19:00:00Z");
    expect(rateLimitResetAt(headers({ "retry-after": "60", "x-ratelimit-reset": String(reset) }), now)).toBe(
      "2026-11-28T19:01:00.000Z",
    );
    expect(rateLimitResetAt(headers(), now)).toBeNull();
    // A secondary limit: the primary window still has calls left, so its reset (up to an hour off) isn't the wait.
    expect(
      rateLimitResetAt(headers({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(reset) }), now),
    ).toBe("2026-11-28T19:01:00.000Z");
    const secondary = thrown(() =>
      classifyGraphqlResponse(
        "github.com",
        403,
        headers({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(reset) }),
        "You have exceeded a secondary rate limit",
      ),
    );
    expect(Date.parse(secondary.resetAt!) - Date.now()).toBeLessThanOrEqual(SECONDARY_LIMIT_WAIT_MS);
    const unknown = thrown(() => classifyGraphqlResponse("github.com", 429, headers(), ""));
    expect(unknown.resetAt).toBeNull();
    expect(unknown.message).toBe("GitHub API rate limit reached on github.com");
  });

  it("treats a GraphQL errors list as a failure with GitHub's message", () => {
    const body = JSON.stringify({ data: null, errors: [{ message: "Head branch was modified" }] });
    expect(() => classifyGraphqlResponse("github.com", 200, headers(), body)).toThrow("Head branch was modified");
    expect(
      kindOf(() =>
        classifyGraphqlResponse("github.com", 200, headers(), JSON.stringify({ errors: [{ type: "NOT_FOUND" }] })),
      ),
    ).toBe("not_found");
    expect(kindOf(() => classifyGraphqlResponse("github.com", 502, headers(), "<html>"))).toBe("response");
    expect(classifyGraphqlResponse("github.com", 200, headers(), JSON.stringify({ data: { a: 1 } }))).toEqual({
      data: { a: 1 },
      errors: [],
    });
  });
});

describe("isTransientHostError", () => {
  it("says which failures another try may get past", () => {
    const err = (kind: GithubApiError["kind"], message: string) => new GithubApiError(kind, "github.com", message);
    for (const transient of [
      err("response", "An internal error occurred, please try again."),
      err("response", "GitHub at github.com returned HTTP 502"),
      err("request", "Could not reach GitHub at github.com"),
      err("request", "anything"),
      err("rate_limited", "GitHub API rate limit exceeded on github.com"),
      new Error("GitHub at github.com timed out"),
    ]) {
      expect(isTransientHostError(transient)).toBe(true);
    }
    for (const lasting of [
      err("response", "Line must be part of the diff"),
      err("response", "GitHub at github.com returned HTTP 422"),
      err("not_found", "Could not resolve to a PullRequest"),
      err("unauthorized", "GitHub refused the credential for github.com"),
      new Error("GitHub returned an unexpected PR shape"),
    ]) {
      expect(isTransientHostError(lasting)).toBe(false);
    }
  });
});
