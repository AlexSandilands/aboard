import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allowRealProcess, check, failOnAttempts, programsOf } from "./noRealClis.ts";

/** Throws the error the setup file's afterEach would, and clears it so this test itself passes. */
const recorded = () => () => failOnAttempts("in this test");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const REFUSED: [string, () => unknown, RegExp][] = [
  ["gh through spawn", () => spawn("gh", ["auth", "status"]), /gh auth status/],
  ["ssh by path through execFileSync", () => execFileSync("/usr/bin/ssh", ["-T", "git@github.com"]), /ssh -T/],
  ["a Windows claude.cmd", () => check("C:\\Program Files\\nodejs\\claude.cmd", ["auth", "status"]), /claude\.cmd/],
  ["codex.exe", () => check("codex.exe", ["login", "status"]), /codex\.exe/],
  ["sh -c", () => check("sh", ["-c", "gh auth status"]), /gh/],
  ["a VAR=x prefix", () => check("/bin/bash", ["-lc", "x=1 codex login"]), /codex/],
  ["shell: true", () => check("gh", ["auth", "status"], true), /gh/],
  ["a later command", () => check("echo hi && claude -p hello", [], true), /claude/],
  ["env and $( )", () => check("sh", ["-c", 'env FOO=1 gh pr view; echo "$(ssh host)"']), /gh|ssh/],
  ["command", () => check("sh", ["-c", "command gh api user"]), /gh/],
  [
    "cmd /c with cross-spawn's quoting",
    () => check("cmd.exe", ["/d", "/e:on", "/v:off", "/s", "/c", '""C:\\tools\\claude.cmd" "auth" "status""']),
    /claude/,
  ],
];

const fakeCmd = join(tmpdir(), "bin", "claude.cmd");
const ALLOWED: [string, () => unknown][] = [
  ["a CLI's name as an argument", () => check("sh", ["-c", "printf '%s' claude"])],
  ["a temp path naming a CLI", () => check("sh", ["-c", `cat ${join(tmpdir(), "claude", "gh.log")}`])],
  [
    "a fake .cmd in a temp folder",
    () => check("cmd.exe", ["/d", "/e:on", "/v:off", "/s", "/c", `""${fakeCmd}" "auth" "status""`]),
  ],
  ["a fake gh in a temp folder", () => check(join(tmpdir(), "x", "gh"), ["auth", "status"])],
  ["git", () => check("git", ["push", "origin"])],
  ["tar", () => check("tar", ["-xzf", "claude.tgz"])],
];

describe("the guard against real CLIs in tests", () => {
  it.each(REFUSED)("refuses %s", (_, start, program) => {
    expect(start).toThrow(/Tests don't run the real/);
    expect(recorded()).toThrow(program);
  });

  it.each(ALLOWED)("allows %s", (_, start) => {
    expect(start).not.toThrow();
  });

  it("still fails the test when the caller swallows the refusal, as a probe in a Promise does", async () => {
    const result = await new Promise<string>((resolve) => {
      try {
        spawn("gh", ["auth", "status"]);
        resolve("started");
      } catch {
        resolve("unknown");
      }
    });
    expect(result).toBe("unknown");
    expect(recorded()).toThrow(/1 real CLI start\(s\) were refused[\s\S]*gh auth status/);
    // Cleared: the next check passes.
    expect(recorded()).not.toThrow();
  });

  it.skipIf(process.platform === "win32")("runs a fake claude script from a temp folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "no-real-clis-"));
    dirs.push(dir);
    const claude = join(dir, "claude");
    writeFileSync(claude, "#!/bin/sh\necho fake claude\n");
    chmodSync(claude, 0o755);
    expect(execFileSync(claude, ["auth", "status"], { encoding: "utf8" })).toBe("fake claude\n");
  });

  it("lets a test opt in until it ends", () => {
    allowRealProcess();
    expect(() => check("gh", ["auth", "status"])).not.toThrow();
    failOnAttempts("during this test");
    expect(() => check("gh", ["auth", "status"])).toThrow(/Tests don.t run the real/);
    expect(recorded()).toThrow(/gh/);
  });

  it("reads the programs a command line starts", () => {
    expect(programsOf("sh", ["-c", "a=1 b=2 gh x | grep y; `ssh z`"])).toEqual(["sh", "gh", "grep", "ssh"]);
    expect(programsOf("node", ["-e", "claude"])).toEqual(["node"]);
  });
});
