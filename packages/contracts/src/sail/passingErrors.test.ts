import { describe, expect, it } from "vitest";
import { isPassingError } from "./passingErrors.ts";

const A = "c22a7d61ff2115e30c2c977699cd2f030728712c";
const B = "4f79591d2e091bc51f5f4db309f7f6ee8566041b";

const passing = [
  // The one that paused Review PRs on 26 December 2026.
  `Couldn't fetch origin: error: cannot lock ref 'refs/remotes/origin/t3/server-freeze': is at ${A} but expected ${B}`,
  "fatal: Unable to create '/w/app/.git/index.lock': File exists.",
  "ssh: connect to host github.com port 22: Connection timed out",
  "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 503",
];

/** What looks like a lock or the network, and would be tried again for ever if it were taken for one. */
const lasting = [
  "fatal: cannot lock ref 'refs/heads/d': 'refs/heads/d/e' exists; cannot create 'refs/heads/d'",
  "fatal: cannot lock ref 'refs/heads/y': Unable to create '/w/app/.git/refs/heads/y.lock': Permission denied",
  "fatal: Unable to create '/w/app/.git/index.lock': No space left on device",
  "fatal: cannot lock ref 'refs/heads/x': reference already exists",
  "fatal: Unable to create '/w/app/pnpm.lock': File exists.",
  `error: cannot lock ref 'refs/remotes/origin/a': is at ${A} but expected ${B}\nerror: cannot lock ref 'refs/remotes/origin/b': 'refs/remotes/origin/b/c' exists; cannot create 'refs/remotes/origin/b'`,
  "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
  "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403",
  "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 500",
  "The requested URL returned error: 503",
  "fatal: unable to access 'https://github.com/a/b/': SSL certificate problem: self-signed certificate",
  "connect ECONNREFUSED 127.0.0.1:5432",
  "Claude Code stopped: timed out after 60 minutes",
  "",
];

describe("the errors an automation tries again by itself", () => {
  it("are a lock or the network, and never what trying again meets again", () => {
    expect(passing.filter((text) => !isPassingError(text))).toEqual([]);
    expect(lasting.filter(isPassingError)).toEqual([]);
  });
});
