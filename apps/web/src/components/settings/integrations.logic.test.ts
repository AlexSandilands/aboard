import { clockTime, type GitHostStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { gitHostAccountRow, gitHostDot } from "./integrations.logic";

const gh = (patch: Partial<GitHostStatus> = {}): GitHostStatus => ({
  kind: "github",
  available: true,
  version: "2.96.0",
  authenticated: true,
  error: null,
  accounts: [],
  ...patch,
});

describe("integration dots", () => {
  it("GitHub warns when gh is missing, signed out, or a host has expired", () => {
    expect(gitHostDot(gh()).tone).toBe("success");
    expect(gitHostDot(gh({ available: false }))).toEqual({ tone: "warning", label: "gh not found" });
    expect(gitHostDot(gh({ authenticated: false })).tone).toBe("warning");
    expect(gitHostDot(gh({ accounts: [{ host: "ghe.example.com", authenticated: false, login: null }] })).tone).toBe(
      "warning",
    );
  });

  it("a git host whose API limit ran out: still signed in, saying when it resets, with no sign-in hint", () => {
    const now = Date.parse("2026-11-28T19:30:00Z");
    const resetAt = "2026-11-28T19:54:00.000Z";
    const account = {
      host: "github.com",
      login: "octo",
      authenticated: true,
      rateLimit: { resource: "core", resetAt },
    };
    expect(gitHostDot(gh({ accounts: [account] }), now)).toEqual({ tone: "warning", label: "API rate limit reached" });
    const row = gitHostAccountRow("github", account, now);
    expect(row).toEqual({
      title: "Using gh as octo",
      description: `Signed in to github.com on this computer. GitHub's REST API limit reached, resets at ${clockTime(resetAt)}: requests that use it wait until then.`,
      badge: { variant: "warning", text: "Rate limited" },
      command: null,
    });
    expect(
      gitHostAccountRow("github", { ...account, rateLimit: { resource: "graphql", resetAt } }, now).description,
    ).toContain("GitHub's GraphQL API limit reached");
    // Once the reset has passed, the last status read's limit no longer shows.
    const after = Date.parse("2026-11-28T19:55:00Z");
    expect(gitHostDot(gh({ accounts: [account] }), after).tone).toBe("success");
    expect(gitHostAccountRow("github", account, after)).toMatchObject({
      title: "Using gh as octo",
      badge: { variant: "success", text: "Signed in" },
    });
    expect(gitHostAccountRow("github", { host: "ghe.example.com", login: null, authenticated: false }, now)).toEqual({
      title: "gh on ghe.example.com",
      description: "The sign-in has expired. Sign in again in a terminal:",
      badge: { variant: "warning", text: "Not signed in" },
      command: "gh auth login --hostname ghe.example.com",
    });
  });

  it("keeps a host gh couldn't reach signed in, with a warning", () => {
    const account = { host: "github.com", login: "octo", authenticated: true, unreachable: true };
    expect(gitHostDot(gh({ accounts: [account] }))).toEqual({ tone: "warning", label: "Couldn't reach GitHub" });
    expect(gitHostAccountRow("github", account)).toEqual({
      title: "Using gh as octo",
      description:
        "Signed in to github.com on this computer. Couldn't reach github.com to check the sign-in, so requests to it may fail until the network is back. The board checks again shortly.",
      badge: { variant: "warning", text: "Can't reach github.com" },
      command: null,
    });
  });
});
