import { clockTime } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createGithubRateLimits } from "./githubRateLimits.ts";

const RESET = Date.parse("2026-11-28T19:54:00Z");

const headers = (remaining: number, opts: { used?: number; reset?: number; resource?: string } = {}) =>
  new Headers({
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-used": String(opts.used ?? 5000 - remaining),
    "x-ratelimit-reset": String((opts.reset ?? RESET) / 1000),
    "x-ratelimit-resource": opts.resource ?? "core",
  });

function setup() {
  let now = Date.parse("2026-11-28T19:00:00Z");
  const warnings: string[] = [];
  const limits = createGithubRateLimits({ log: { warn: (m: string) => void warnings.push(m) }, now: () => now });
  return { limits, warnings, setNow: (iso: string) => (now = Date.parse(iso)) };
}

describe("createGithubRateLimits", () => {
  it("keeps each resource's window and counts the board's calls in it, starting again in a new window", () => {
    const { limits } = setup();
    limits.record("GitHub.com", "rest", headers(4000));
    limits.record("github.com", "rest", headers(3990));
    limits.record("github.com", "graphql", headers(4500, { resource: "graphql" }));
    expect(limits.windows("github.com")).toEqual([
      { resource: "core", limit: 5000, remaining: 3990, used: 1010, resetAt: RESET, boardCalls: 2 },
      { resource: "graphql", limit: 5000, remaining: 4500, used: 500, resetAt: RESET, boardCalls: 1 },
    ]);
    limits.record("github.com", "rest", headers(4999, { reset: RESET + 3_600_000 }));
    expect(limits.windows("github.com")[0]).toMatchObject({ remaining: 4999, boardCalls: 1 });
    // An answer without the headers (a 5xx page) changes nothing.
    limits.record("github.com", "rest", new Headers());
    expect(limits.windows("github.com")[0]).toMatchObject({ boardCalls: 1 });
  });

  it("logs once when a limit runs out, with the board's share of what GitHub counts as used", () => {
    const { limits, warnings } = setup();
    for (let i = 0; i < 3; i += 1) limits.record("github.com", "rest", headers(2 - i, { used: 4998 + i }));
    limits.record("github.com", "rest", headers(0, { used: 5000 }));
    expect(warnings).toEqual([
      `[github] core limit used up on github.com (5000/5000, resets ${clockTime(new Date(RESET).toISOString())}); the board made 3 of those calls`,
    ]);
  });

  it("says a used-up limit refuses requests of its kind until the reset, and when it runs low", () => {
    const { limits, setNow } = setup();
    limits.record("github.com", "rest", headers(600));
    expect(limits.low("github.com", "rest")).toBe(false);
    limits.record("github.com", "rest", headers(400));
    expect(limits.low("github.com", "rest")).toBe(true);
    expect(limits.low("github.com", "graphql")).toBe(false);
    expect(limits.exhausted("github.com", "rest")).toBeNull();
    limits.record("github.com", "rest", headers(0));
    expect(limits.exhausted("github.com", "rest")).toEqual({
      resource: "core",
      resetAt: "2026-11-28T19:54:00.000Z",
    });
    expect(limits.exhausted("github.com", "graphql")).toBeNull();
    expect(limits.exhausted("ghe.example.com", "rest")).toBeNull();
    setNow("2026-11-28T19:54:01Z");
    expect(limits.exhausted("github.com", "rest")).toBeNull();
    expect(limits.low("github.com", "rest")).toBe(false);
  });

  it("holds requests back after a refusal that only said when to try again (a secondary limit)", () => {
    const { limits, setNow } = setup();
    limits.record("github.com", "graphql", headers(4000, { resource: "graphql" }));
    limits.refused("github.com", "graphql", "2026-11-28T19:01:00.000Z");
    expect(limits.exhausted("github.com", "graphql")).toEqual({
      resource: "graphql",
      resetAt: "2026-11-28T19:01:00.000Z",
    });
    setNow("2026-11-28T19:01:00Z");
    expect(limits.exhausted("github.com", "graphql")).toBeNull();
    // A refusal without a time to wait for holds nothing back: the next request asks again.
    limits.refused("github.com", "graphql", null);
    expect(limits.exhausted("github.com", "graphql")).toBeNull();
  });
});
