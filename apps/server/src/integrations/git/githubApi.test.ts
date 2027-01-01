import { describe, expect, it } from "vitest";
import { GhError, type RunGh } from "./gh.ts";
import {
  createGhTokens,
  createGithubApi,
  githubGraphqlUrl,
  parseGhAuthStatus,
  type GithubTokens,
} from "./githubApi.ts";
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

describe("githubGraphqlUrl", () => {
  it("maps github.com, GHE.com and Enterprise Server hosts", () => {
    expect(githubGraphqlUrl("github.com")).toBe("https://api.github.com/graphql");
    expect(githubGraphqlUrl("GitHub.com")).toBe("https://api.github.com/graphql");
    expect(githubGraphqlUrl("example.ghe.com")).toBe("https://api.example.ghe.com/graphql");
    expect(githubGraphqlUrl("git.example.org")).toBe("https://git.example.org/api/graphql");
  });
});

describe("parseGhAuthStatus", () => {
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
});
