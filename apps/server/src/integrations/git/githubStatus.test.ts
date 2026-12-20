import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GhError, type RunGh } from "./gh.ts";
import { createGhStatus, GH_STATUS_INTERVAL_MS, GH_STATUS_RETRY_MS } from "./githubStatus.ts";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/gh/${name}`, import.meta.url), "utf8");

/** A gh that is installed and answers `auth status` and `api rate_limit` as given; records what it was asked. */
function fakeGh(answers: { authStatus: string; rateLimit?: string | Error }) {
  const calls: string[] = [];
  const runGh: RunGh = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "--version") return "gh version 2.96.0 (2026-10-01)\n";
    // gh exits non-zero when a login has gone bad, but still prints every host.
    if (args[0] === "auth") throw new GhError("exit status 1", false, answers.authStatus);
    if (args[0] === "api" && args[1] === "rate_limit") {
      if (answers.rateLimit instanceof Error) throw answers.rateLimit;
      if (answers.rateLimit !== undefined) return answers.rateLimit;
    }
    throw new GhError(`unexpected gh ${args.join(" ")}`, false);
  };
  return { runGh, calls };
}

describe("createGhStatus", () => {
  const during = Date.parse("2026-11-28T19:30:00Z");
  const after = Date.parse("2026-11-28T19:55:00Z");

  it("keeps a login gh calls invalid over a used-up rate limit signed in, with when it resets", async () => {
    const gh = fakeGh({ authStatus: fixture("auth-status-rate-limited.json"), rateLimit: fixture("rate-limit.json") });
    let now = during;
    const status = createGhStatus(gh.runGh, { now: () => now });
    expect(await status.check()).toEqual({
      kind: "github",
      available: true,
      version: "2.96.0",
      authenticated: true,
      error: null,
      accounts: [
        {
          host: "github.com",
          login: "octo",
          authenticated: true,
          rateLimit: { resource: "core", resetAt: "2026-11-28T19:54:00.000Z" },
        },
      ],
    });
    expect(gh.calls).toContain("api rate_limit --hostname github.com");
    expect(status.signedInTo("github.com")).toBe(true);
    expect(status.rateLimit("github.com")).toEqual({ resource: "core", resetAt: "2026-11-28T19:54:00.000Z" });

    // Read again at the reset, not ten minutes after the last read.
    now = after;
    expect(status.rateLimit("github.com")).toBeNull();
    const before = gh.calls.length;
    await status.ensure();
    expect(gh.calls.length).toBeGreaterThan(before);
  });

  it("leaves the login signed out when `gh api rate_limit` doesn't confirm the token", async () => {
    const gh = fakeGh({
      authStatus: fixture("auth-status-rate-limited.json"),
      rateLimit: new GhError("HTTP 401: Bad credentials", false),
    });
    const status = createGhStatus(gh.runGh, { now: () => during });
    expect(await status.check()).toMatchObject({
      authenticated: false,
      error: expect.stringMatching(/gh auth login/),
      accounts: [{ host: "github.com", login: "octo", authenticated: false }],
    });
    expect(status.signedInTo("github.com")).toBe(false);
  });

  it("is signed in without a limit when the limit reset between the two reads", async () => {
    const gh = fakeGh({ authStatus: fixture("auth-status-rate-limited.json"), rateLimit: fixture("rate-limit.json") });
    const status = createGhStatus(gh.runGh, { now: () => after });
    expect((await status.check()).accounts).toEqual([
      { host: "github.com", login: "octo", authenticated: true, rateLimit: null },
    ]);
  });

  it("doesn't ask for the rate limit of a login that failed for another reason", async () => {
    const authStatus = JSON.stringify({
      hosts: { "github.com": [{ state: "error", active: true, login: "octo", error: "HTTP 401: Bad credentials" }] },
    });
    const gh = fakeGh({ authStatus });
    const status = createGhStatus(gh.runGh, { now: () => during });
    expect((await status.check()).authenticated).toBe(false);
    expect(gh.calls.some((c) => c.startsWith("api"))).toBe(false);
  });

  it("keeps an unreachable login signed in and reads the status again after the short retry, not 10 minutes", async () => {
    const answers = { authStatus: fixture("auth-status-unreachable.json") };
    const gh = fakeGh(answers);
    let now = during;
    const status = createGhStatus(gh.runGh, { now: () => now });
    const first = await status.check();
    expect(first.authenticated).toBe(true);
    expect(first.error).toBeNull();
    expect(first.accounts).toEqual([{ host: "github.com", login: "octo", authenticated: true, unreachable: true }]);
    expect(status.signedInTo("github.com")).toBe(true);
    expect(gh.calls.some((c) => c.startsWith("api"))).toBe(false);

    const authCalls = () => gh.calls.filter((c) => c.startsWith("auth")).length;
    now += GH_STATUS_RETRY_MS - 1;
    await status.ensure();
    expect(authCalls()).toBe(1);

    // The network is back.
    answers.authStatus = JSON.stringify({
      hosts: { "github.com": [{ state: "success", active: true, login: "octo" }] },
    });
    now += 2;
    const next = await status.ensure();
    expect(authCalls()).toBe(2);
    expect(next.accounts).toEqual([{ host: "github.com", login: "octo", authenticated: true }]);

    // Back to the long interval once every host answered.
    now += GH_STATUS_RETRY_MS + 1;
    await status.ensure();
    expect(authCalls()).toBe(2);
    now += GH_STATUS_INTERVAL_MS;
    await status.ensure();
    expect(authCalls()).toBe(3);
  });
});
