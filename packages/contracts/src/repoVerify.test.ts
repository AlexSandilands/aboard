import { describe, expect, it } from "vitest";
import { BRAND, verifyFilePath } from "./brand.ts";
import { FoundVerifyFile } from "./projectChecks.ts";
import {
  readVerifyFile,
  RepoVerifyStep,
  VERIFY_TAIL_MAX,
  verifyCommandLine,
  verifyFileText,
  VerifyRun,
} from "./repoVerify.ts";

describe("the repo's verify step", () => {
  it("lives in a folder named for the product, with / on every OS", () => {
    expect(verifyFilePath()).toBe(`.${BRAND.id}/verify.json`);
  });

  it("is a program and its arguments, with a timeout of 20 minutes unless it says, at most 60", () => {
    expect(RepoVerifyStep.parse({ command: ["pnpm", "check"] })).toEqual({
      command: ["pnpm", "check"],
      timeoutMinutes: 20,
    });
    expect(RepoVerifyStep.safeParse({ command: ["make"], timeoutMinutes: 61 }).success).toBe(false);
    expect(RepoVerifyStep.safeParse({ command: [] }).success).toBe(false);
    expect(RepoVerifyStep.safeParse({ command: "pnpm check" }).success).toBe(false);
    expect(RepoVerifyStep.safeParse({ command: ["a\0b"] }).success).toBe(false);
  });

  it("reads an invalid file as a reason, not as no step", () => {
    expect(readVerifyFile('{"command":["pnpm","check"],"timeoutMinutes":30}')).toEqual({
      ok: true,
      step: { command: ["pnpm", "check"], timeoutMinutes: 30 },
    });
    // Not quoting the text: the parser's message would carry the start of whatever the file holds.
    expect(readVerifyFile("ghp_secret")).toEqual({ ok: false, error: `${verifyFilePath()} isn't JSON` });
    // A misspelt key isn't quietly the default.
    expect(readVerifyFile('{"command":["make","test"],"timeout":5}')).toMatchObject({ ok: false });
    expect(readVerifyFile('{"command":[]}')).toMatchObject({
      ok: false,
      error: expect.stringContaining(`${verifyFilePath()}: command`),
    });
  });

  it("writes the file the owner commits, and the line the user reads", () => {
    const step = { command: ["pnpm", "test", "--", "--grep", "a b"], timeoutMinutes: 20 };
    expect(readVerifyFile(verifyFileText(step))).toEqual({ ok: true, step });
    expect(verifyCommandLine(step.command)).toBe('pnpm test -- --grep "a b"');
  });

  it("is bounded as a machine reports it, as Cortex stores it on the project and sends it to every browser", () => {
    const run = {
      declared: true,
      command: ["pnpm", "check"],
      ok: false,
      exitCode: 1,
      timedOut: false,
      durationMs: 10,
      tail: "x".repeat(VERIFY_TAIL_MAX),
    };
    expect(VerifyRun.safeParse(run).success).toBe(true);
    expect(VerifyRun.safeParse({ ...run, tail: "x".repeat(VERIFY_TAIL_MAX + 1) }).success).toBe(false);
    expect(VerifyRun.safeParse({ ...run, command: Array.from({ length: 65 }, () => "a") }).success).toBe(false);
    expect(VerifyRun.safeParse({ ...run, command: ["x".repeat(1_001)] }).success).toBe(false);
    const found = { path: verifyFilePath(), step: null, error: "bad" };
    expect(FoundVerifyFile.safeParse(found).success).toBe(true);
    expect(FoundVerifyFile.safeParse({ ...found, error: "x".repeat(1_001) }).success).toBe(false);
    expect(FoundVerifyFile.safeParse({ ...found, path: "x".repeat(201) }).success).toBe(false);
  });
});
