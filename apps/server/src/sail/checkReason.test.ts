import { isPassingError } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { checkReason } from "./checkReason.ts";

const DOWN = "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com";
const SSH_DOWN = "ssh: connect to host github.com port 22: Connection timed out";
const SSH_ADVICE =
  "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.";

const LOCK = "fatal: Unable to create '/repo/.git/index.lock': File exists.";
const LOCKED = `${LOCK}\n\nAnother git process seems to be running in this repository, or the lock file may be stale\n`;
const LOCKED_BEFORE = `${LOCK}\n\nAnother git process seems to be running in this repository, e.g.\nan editor opened by 'git commit'. Please make sure all processes\nare terminated then try again. If it still fails, a git process\nmay have crashed in this repository earlier:\nremove the file manually to continue.\n`;

/** An error nobody caught, as Node prints it. */
const uncaught = (message: string, fields = "") =>
  `/tmp/check.cjs:12\n    throw error;\n    ^\n\n${message}\n    at run (/tmp/check.cjs:12:11)\n    at node:internal/main/run_main_module:36:49${fields}\n\nNode.js v24.1.0\n`;

describe("why a check script failed", () => {
  it.each([
    ["a git command's own error", `From github.com:a/b\n${DOWN}\n`, DOWN],
    ["ssh's line with git's after it", `${SSH_DOWN}\n${SSH_ADVICE}\n`, SSH_DOWN],
    [
      "a command that failed in Node, without its stack and fields",
      uncaught(`Error: Command failed: git fetch\n${DOWN}\n`, " {\n  status: 128,\n  stderr: 'x'\n}"),
      `Error: Command failed: git\n${DOWN}`,
    ],
    [
      "the cause Node gives below",
      uncaught(
        "TypeError: fetch failed",
        " {\n  [cause]: Error: getaddrinfo ENOTFOUND api.github.com\n      at lookup (node:dns:1:1) {\n    code: 'ENOTFOUND'\n  }\n}",
      ),
      "TypeError: fetch failed\nCaused by: Error: getaddrinfo ENOTFOUND api.github.com",
    ],
    [
      "the cause of an error at a module's top level",
      "node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\n[TypeError: fetch failed] {\n  [cause]: Error: getaddrinfo ENOTFOUND api.github.com\n      at lookup (node:dns:1:1) {\n    code: 'ENOTFOUND'\n  }\n}\n\nNode.js v24.1.0\n",
      "TypeError: fetch failed\nCaused by: Error: getaddrinfo ENOTFOUND api.github.com",
    ],
    ["a lock with git's advice after it", LOCKED, LOCK],
    ["a lock with an older git's advice after it", LOCKED_BEFORE, LOCK],
    [
      "ssh's error after a command of several lines in Node, without the command",
      uncaught(`Error: Command failed: set -e\ngit fetch\n${SSH_DOWN}\n${SSH_ADVICE}\n`),
      `Error: Command failed: set\n${SSH_DOWN}`,
    ],
    [
      "gh's error after a command of several lines in Node",
      uncaught(
        "Error: Command failed: set -e\ngh pr list\nerror connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n",
      ),
      "error connecting to api.github.com\ncheck your internet connection",
    ],
    [
      "a message that starts with ssh's error and ends with git's advice",
      uncaught(`Error: ${SSH_DOWN}\n${SSH_ADVICE}`),
      SSH_DOWN,
    ],
    ["a message that ends with the network failure after another try's", uncaught(`Error: ${SSH_DOWN}\n${DOWN}`), DOWN],
    ["a lock a command in Node met", uncaught(`Error: Command failed: git add .\n${LOCKED_BEFORE}\n`), LOCK],
  ])("is %s, which passes by itself", (_what, stderr, said) => {
    expect(checkReason(stderr)).toContain(said);
    expect(isPassingError(`The check exited with 1: ${checkReason(stderr)}`)).toBe(true);
  });

  it.each([
    [
      "a fault after a network warning",
      `${DOWN}\n${uncaught("TypeError: x is undefined")}`,
      "TypeError: x is undefined",
    ],
    [
      "a git command that failed in silence after a network warning",
      `${DOWN}\n${uncaught("Error: Command failed: git show-ref --verify --quiet refs/heads/x", " {\n  status: 1,\n  stderr: null\n}")}`,
      "Error: Command failed: git",
    ],
    ["an indented error after a network warning", `${DOWN}\n  No release branch\n`, "No release branch"],
    [
      "an indented error with a stack after a network warning",
      `${DOWN}\n  No release branch\n    at run (/tmp/check.cjs:12:11)\n`,
      "No release branch",
    ],
    [
      "a lock file git may not write",
      "fatal: Unable to create '/repo/.git/index.lock': Permission denied\n",
      "fatal: Unable to create '/repo/.git/index.lock': Permission denied",
    ],
    [
      "a lock after a folder git may not write",
      `error: /repo/.git/objects: Permission denied\n${LOCKED_BEFORE}`,
      "error: /repo/.git/objects: Permission denied",
    ],
    [
      "another failure after a network warning of the same command in Node",
      uncaught(
        "Error: Command failed: /bin/sh check.sh\ngetaddrinfo ENOTFOUND github.com\nfatal: missing release branch\n",
      ),
      "Error: Command failed: /bin/sh\nfatal: missing release branch",
    ],
    [
      "a failure in words of its own after a network warning of the same command",
      uncaught(`Error: Command failed: /bin/sh check.sh\n${DOWN}\nNo release branch\n`),
      "Error: Command failed: /bin/sh",
    ],
    [
      "the same with no caret above it",
      `Error: Command failed: /bin/sh check.sh\nError: getaddrinfo ENOTFOUND github.com\nNo release branch\n    at run (/tmp/check.cjs:12:11)\n`,
      "Error: Command failed: /bin/sh",
    ],
    [
      "the same said with no stack",
      `Command failed: /bin/sh check.sh\n${DOWN}\nNo release branch\n`,
      "Command failed: /bin/sh",
    ],
    [
      "another failure after a network warning in a message of the script's own",
      uncaught(`Error: The fetch failed\n${DOWN}\nNo release branch`),
      "Error: The fetch failed\nNo release branch",
    ],
    [
      "another failure below a network failure that starts the message",
      uncaught(
        `Error: ${DOWN}\nfatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403\n`,
      ),
      "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403",
    ],
    [
      "the same with no caret above it",
      "Error: getaddrinfo ENOTFOUND github.com\nNo release branch\n    at run (/tmp/check.cjs:12:11)\n",
      "No release branch",
    ],
    ["a last line after a network warning", `Error: ${DOWN}\nNo token is set\n`, "No token is set"],
    [
      "a Python error after a network warning",
      `${DOWN}\nTraceback (most recent call last):\n  File "check.py", line 3, in <module>\nKeyError: 'runs'\n`,
      "KeyError: 'runs'",
    ],
    [
      "a lasting cause said before the network's",
      `git@github.com: Permission denied (publickey).\n${DOWN}\n`,
      "git@github.com: Permission denied (publickey).",
    ],
  ])("is %s, which stays", (_what, stderr, said) => {
    expect(checkReason(stderr)).toBe(said);
    expect(isPassingError(checkReason(stderr))).toBe(false);
  });

  it.each([
    ["curl's -u in Node", uncaught("Error: Command failed: curl -u me:hunter2 https://a.test\ncurl: (22) 401")],
    [
      "a command over several lines",
      uncaught("Error: Command failed: curl \\\n  -u me:hunter2 \\\n  a.test\ncurl: (22) 401"),
    ],
    ["a script of several lines", uncaught("Error: Command failed: set -e\ncurl -u me:hunter2 a.test\ncurl: (22) 401")],
    ["a later line of a script", uncaught("Error: Command failed: set -e\ndeploy --key hunter2")],
    ["a later line of a script, said with no stack", "Command failed: set -e\ndeploy --key hunter2\n"],
    [
      "a later line of a script that also failed for good",
      uncaught(
        `Error: Command failed: set -e\ndeploy --key hunter2 || echo permission denied\n${DOWN}`,
        " {\n  cmd: 'set -e\\ndeploy --key hunter2 || echo permission denied'\n}",
      ),
    ],
    [
      "the line bash couldn't read",
      uncaught("Error: Command failed: set -e\ndeploy --key hunter2 )\n/bin/sh: -c: line 2: `deploy --key hunter2 )'"),
    ],
    ["an API key", uncaught('Error: Command failed: curl -H "X-API-Key: hunter2" a.test\ncurl: (22) 401')],
    [
      "git's extra header",
      uncaught("Error: Command failed: git -c http.extraHeader='Authorization: Basic aHVudGVyMg==' fetch"),
    ],
    ["a value set for the command", uncaught("Error: Command failed: PGPASS=hunter2 psql")],
    [
      "a list in Python",
      "subprocess.CalledProcessError: Command '['curl', '-u', 'me:hunter2', 'a.test']' returned non-zero exit status 22.\n",
    ],
    [
      "a shell line in Python",
      "subprocess.TimeoutExpired: Command 'curl -H \"X-API-Key: hunter2\" a.test' timed out after 5 seconds\n",
    ],
    ["a header said on its own", "rejected X-API-Key: hunter2\n"],
    ["a command set -x printed", "+ deploy --key hunter2\n"],
    ["a lasting cause", `curl -H 'X-API-Key: hunter2': permission denied\n${DOWN}\n`],
  ])("keeps %s out", (_what, stderr) => {
    const reason = checkReason(stderr)!;
    expect(reason).not.toMatch(/hunter2|aHVudGVyMg/);
    expect(reason).toMatch(/Command|X-API-Key|deploy/);
  });

  it("is short, holds no credentials, and is nothing when nothing was said", () => {
    const long = checkReason(uncaught(`Error: ${"x".repeat(5_000)}\n${"line\n".repeat(500)}why`))!;
    expect(long.length).toBeLessThan(2_000);
    expect(long).toMatch(/^Error: x+…\n[^]*\nwhy$/);
    expect(checkReason("fatal: could not read https://me:hunter2@example.com/a")).not.toContain("hunter2");
    expect(checkReason(" \n\n")).toBeNull();
  });
});
