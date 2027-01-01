import { isPassingError } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { checkReason } from "./checkReason.ts";

const DOWN = "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com";
const SSH_DOWN = "ssh: connect to host github.com port 22: Connection timed out";
const SSH_ADVICE =
  "fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.";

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
      `Error: Command failed: git fetch\n${DOWN}`,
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
    [
      "what git said itself, above Node's error",
      `${DOWN}\n${uncaught("Error: Command failed: git fetch", " {\n  status: 128,\n  stderr: null\n}")}`,
      `${DOWN}\nError: Command failed: git fetch`,
    ],
    [
      "what ssh said itself, above Python's error",
      `${SSH_DOWN}\n${SSH_ADVICE}\nTraceback (most recent call last):\n  File "check.py", line 3, in <module>\n    run()\nsubprocess.CalledProcessError: Command '['git', 'fetch']' returned non-zero exit status 128.\n`,
      SSH_DOWN,
    ],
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
      "another command that failed after a network warning",
      `${DOWN}\n${uncaught("Error: Command failed: node build.js")}`,
      "Error: Command failed: node build.js",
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

  it("is short, holds no credentials, and is nothing when nothing was said", () => {
    const long = checkReason(uncaught(`Error: ${"x".repeat(5_000)}\n${"line\n".repeat(500)}why`))!;
    expect(long.length).toBeLessThan(2_000);
    expect(long).toMatch(/^Error: x+…\n[^]*\nwhy$/);
    expect(checkReason("fatal: could not read https://me:hunter2@example.com/a")).not.toContain("hunter2");
    expect(checkReason(" \n\n")).toBeNull();
  });
});
