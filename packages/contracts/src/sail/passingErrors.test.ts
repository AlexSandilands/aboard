import { describe, expect, it } from "vitest";
import { isLockedError, isPassingError } from "./passingErrors.ts";

const A = "c22a7d61ff2115e30c2c977699cd2f030728712c";
const B = "4f79591d2e091bc51f5f4db309f7f6ee8566041b";

const locked = [
  // The one that paused Review PRs on 26 December 2026.
  `Couldn't fetch origin: error: cannot lock ref 'refs/remotes/origin/t3/server-freeze': is at ${A} but expected ${B}`,
  // Cut off as `gitError` cuts it, in the middle of a second one.
  `Couldn't fetch origin: error: cannot lock ref 'refs/remotes/origin/a': is at ${A} but expected ${B}\nerror: cannot lock ref 'refs/remotes/origin/b': is at c22a`,
  "Couldn't add a worktree from origin/x: Preparing worktree (new branch 'x')\nfatal: cannot lock ref 'refs/heads/x': Unable to create '/w/app/.git/refs/heads/x.lock': File exists.\n\nAnother git process seems to be running in this repository",
  "fatal: Unable to create '/w/app/.git/index.lock': File exists.",
  "fatal: Unable to create '/w/app/.git/worktrees/12-ab/index.lock': File exists.",
  "error: Unable to create 'C:/w/app/.git/packed-refs.lock': File exists.",
  "error: cannot lock ref 'refs/remotes/origin/new': reference already exists",
];

const network = [
  "Couldn't fetch origin: fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com",
  "fatal: unable to access 'https://github.com/a/b/': Failed to connect to github.com port 443 after 3 ms: Could not connect to server",
  "fatal: unable to access 'https://github.com/a/b/': Recv failure: Connection reset by peer",
  "ssh: Could not resolve hostname github.com: Temporary failure in name resolution\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights",
  "ssh: connect to host github.com port 22: Connection timed out",
  "getaddrinfo EAI_AGAIN api.github.com",
  "read ECONNRESET",
  "Could not reach GitHub at github.com (after 3 tries)",
  "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
];

const lasting = [
  // Locks that aren't: something is in the way for good.
  "fatal: cannot lock ref 'refs/heads/d': 'refs/heads/d/e' exists; cannot create 'refs/heads/d'",
  "fatal: cannot lock ref 'refs/heads/y': Unable to create '/w/app/.git/refs/heads/y.lock': Permission denied",
  "fatal: Unable to create '/w/app/.git/index.lock': No space left on device",
  "fatal: Unable to create '/w/app/.git/index.lock': Read-only file system",
  "error: cannot lock ref 'refs/remotes/origin/x': unable to resolve reference 'refs/remotes/origin/x': reference broken",
  "fatal: cannot lock ref 'refs/heads/x': reference already exists",
  "fatal: Unable to create '/w/app/pnpm.lock': File exists.",
  `error: cannot lock ref 'refs/remotes/origin/a': is at ${A} but expected ${B}\nerror: cannot lock ref 'refs/remotes/origin/b': 'refs/remotes/origin/b/c' exists; cannot create 'refs/remotes/origin/b'`,
  // Refusals that read like the network.
  "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
  "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403",
  "fatal: unable to access 'https://github.com/a/b/': SSL certificate problem: self-signed certificate",
  "Could not resolve to a PullRequest with the number of 7.",
  "connect ECONNREFUSED 127.0.0.1:5432",
  // Failures of the work itself.
  "exited with code 1",
  "Claude Code stopped: timed out after 60 minutes",
  "The reviewer's answer wasn't a review: invalid",
  "No branch feat/thing to work on",
  "",
];

describe("passing errors", () => {
  it.each(locked)("a lock passes: %s", (text) => {
    expect(isLockedError(text)).toBe(true);
    expect(isPassingError(text)).toBe(true);
  });

  it.each(network)("the network passes, and is no lock: %s", (text) => {
    expect(isPassingError(text)).toBe(true);
    expect(isLockedError(text)).toBe(false);
  });

  it.each(lasting)("anything else is lasting: %s", (text) => {
    expect(isPassingError(text)).toBe(false);
    expect(isLockedError(text)).toBe(false);
  });

  it("takes a run with no error as lasting", () => {
    expect(isPassingError(null)).toBe(false);
  });
});
