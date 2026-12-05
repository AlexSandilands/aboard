import { clockTime, type GitHostStatus, type TerminalInfo } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { gitHostAccountRow, gitHostDot, modelPricesDot, modelPricesLine, terminalDot } from "./integrations.logic";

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
      description: `Signed in as octo. GitHub's REST API limit reached, resets at ${clockTime(resetAt)}: requests that use it wait until then.`,
      badge: { variant: "warning", text: "Rate limited" },
    });
    expect(row.description).not.toMatch(/gh auth login/);
    expect(
      gitHostAccountRow("github", { ...account, rateLimit: { resource: "graphql", resetAt } }, now).description,
    ).toContain("GitHub's GraphQL API limit reached");
    // Once the reset has passed, the last status read's limit no longer shows.
    const after = Date.parse("2026-11-28T19:55:00Z");
    expect(gitHostDot(gh({ accounts: [account] }), after).tone).toBe("success");
    expect(gitHostAccountRow("github", account, after)).toEqual({
      description: "Signed in as octo.",
      badge: { variant: "success", text: "Signed in" },
    });
    expect(gitHostAccountRow("github", { host: "ghe.example.com", login: null, authenticated: false }, now)).toEqual({
      description: "Sign-in expired. Run `gh auth login --hostname ghe.example.com`.",
      badge: { variant: "warning", text: "Not signed in" },
    });
  });

  it("keeps a host gh couldn't reach signed in, with a warning", () => {
    const account = { host: "github.com", login: "octo", authenticated: true, unreachable: true };
    expect(gitHostDot(gh({ accounts: [account] }))).toEqual({ tone: "warning", label: "Couldn't reach GitHub" });
    expect(gitHostAccountRow("github", account)).toEqual({
      description:
        "Signed in as octo. Couldn't reach github.com to check the sign-in, so requests to it may fail until the network is back. The board checks again shortly.",
      badge: { variant: "warning", text: "Can't reach github.com" },
    });
  });

  it("Terminal", () => {
    const info = { error: null } as TerminalInfo;
    expect(terminalDot(info).tone).toBe("success");
    expect(terminalDot({ ...info, error: "No terminal" }).tone).toBe("warning");
  });
});

describe("model prices", () => {
  const base = { models: 242, lastFailedAt: null } as const;
  const rel = (iso: string) => `at ${iso}`;

  it("says which prices estimates use, and a failed fetch", () => {
    const fresh = { ...base, source: "litellm", asOf: "T1", status: "fresh" } as const;
    expect(modelPricesLine(fresh, rel)).toBe("LiteLLM's prices for 242 models, fetched at T1.");
    expect(modelPricesDot(fresh).tone).toBe("success");
    const failed = { ...fresh, status: "cached", lastFailedAt: "T2" } as const;
    expect(modelPricesLine(failed, rel)).toBe(
      "LiteLLM's prices for 242 models, fetched at T1. The last fetch failed at T2.",
    );
    expect(modelPricesDot(failed).tone).toBe("warning");
    const none = {
      models: null,
      lastFailedAt: null,
      source: "built_in",
      asOf: "2026-11-11",
      status: "unavailable",
    } as const;
    expect(modelPricesLine(none, rel)).toBe(
      "Nothing fetched yet, so estimates use the board's built-in prices (as of 2026-11-11).",
    );
    const off = { ...none, status: "off" } as const;
    expect(modelPricesLine(off, rel)).toBe("Estimates use the board's built-in prices (as of 2026-11-11).");
    expect(modelPricesDot(off).tone).toBe("muted");
    expect(modelPricesDot(undefined).label).toBe("Checking");
  });
});
