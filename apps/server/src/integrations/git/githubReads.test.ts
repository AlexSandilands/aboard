import { describe, expect, it } from "vitest";
import { createGhTokens, createGithubApi, githubRestUrl } from "./githubApi.ts";
import type { FetchFn } from "../t3/t3.ts";

describe("githubRestUrl", () => {
  it("maps github.com, GHE.com and Enterprise Server hosts", () => {
    expect(githubRestUrl("GitHub.com")).toBe("https://api.github.com");
    expect(githubRestUrl("example.ghe.com")).toBe("https://api.example.ghe.com");
    expect(githubRestUrl("git.example.org")).toBe("https://git.example.org/api/v3");
  });
});

describe("GithubApi.rest", () => {
  it("GETs with the gh token and maps refusals to GithubApiError", async () => {
    const seen: { url: string; method: string | undefined; auth: string | null }[] = [];
    const fetch: FetchFn = async (url, init = {}) => {
      seen.push({ url, method: init.method, auth: new Headers(init.headers).get("authorization") });
      if (url.endsWith("/missing")) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      if (url.endsWith("/limited"))
        return new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const login = { tokens: createGhTokens({ runGh: async () => "secret-ish\n" }) };
    const api = createGithubApi({ login: () => login, fetch });
    expect(await api.rest({ host: "git.example.org", repo: "a/b" }, "/repos/a/b")).toEqual({ ok: true });
    expect(seen[0]).toEqual({
      url: "https://git.example.org/api/v3/repos/a/b",
      method: "GET",
      auth: "bearer secret-ish",
    });
    await expect(api.rest({ host: "github.com", repo: "a/b" }, "/missing")).rejects.toMatchObject({
      kind: "not_found",
    });
    await expect(api.rest({ host: "github.com", repo: "a/b" }, "/limited")).rejects.toMatchObject({
      kind: "rate_limited",
    });
  });
});
