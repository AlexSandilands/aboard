import { describe, expect, it } from "vitest";
import { verifyFilePath } from "./brand.ts";
import { readVerifyFile } from "./repoVerify.ts";

describe("the repo's verify step", () => {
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
});
