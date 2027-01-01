import { GITHUB_HOST, type GitHostStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { GitHost } from "./gitHost.ts";
import { createGitHosts, gitHostActions } from "./gitHosts.ts";

/** A GitHub-kind host whose CLI is signed in to `signedIn`; only what the registry reads is real. */
function fakeHost(signedIn: string[]): GitHost & { ensured: number } {
  const status: GitHostStatus = {
    kind: "github",
    available: true,
    version: "2.96.0",
    authenticated: signedIn.length > 0,
    error: null,
    accounts: signedIn.map((host) => ({ host, login: "me", authenticated: true })),
  };
  const host = {
    kind: "github",
    definition: GITHUB_HOST,
    ensured: 0,
    status: () => status,
    checkStatus: async () => status,
    async ensureStatus() {
      host.ensured += 1;
      return status;
    },
    claims: (h: string) => GITHUB_HOST.claimsHost(h) || signedIn.includes(h.toLowerCase()),
    reaches: (h: string) => signedIn.includes(h.toLowerCase()),
    holdsTasks: (h: string) => h === "github.com" || signedIn.includes(h),
    requireSignedIn: async () => {},
    prHead: async () => "abc",
    prBase: async () => ({ ref: "main", changedAt: null }),
    agentHints: () => ({ checks: "checks" }),
  };
  return host as unknown as GitHost & { ensured: number };
}

describe("GitHosts", () => {
  it("sends actions to the host serving the PR, and refuses one no kind serves", async () => {
    const actions = gitHostActions(createGitHosts([fakeHost(["github.com"])]), {
      mergeIntoEpicBranch: () => Promise.reject(new Error("no")),
    });
    expect(await actions.prHead({ host: "github.com", repo: "o/r", number: 1 })).toBe("abc");
    await expect(actions.prHead({ host: "gitlab.com", repo: "o/r", number: 1 })).rejects.toThrow(
      "GitHub CLI (gh) is not signed in to gitlab.com: run `gh auth login --hostname gitlab.com`",
    );
  });
});
