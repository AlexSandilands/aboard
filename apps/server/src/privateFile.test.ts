import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPrivateJson, restrictOnWindows, writePrivateJson } from "./privateFile.ts";

// Files that hold a credential (a runner's connection.json): readable by the user alone, on every platform (U-C1c).

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a private file", () => {
  it.skipIf(process.platform === "win32")("is 0600 where there are mode bits", () => {
    const dir = mkdtempSync(join(tmpdir(), "private-"));
    dirs.push(dir);
    const path = join(dir, "connection.json");
    writePrivateJson(path, { token: "a.b" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readPrivateJson(path)).toEqual({ token: "a.b" });
  });

  it("keeps only this user's entry in its ACL on Windows, and says so when it can't", () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const run = ((file: string, args: readonly string[]) => {
      calls.push({ file, args });
      return Buffer.from("");
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    expect(restrictOnWindows("C:\\data\\connection.json", run)).toBe(true);
    expect(calls).toEqual([
      {
        file: "icacls",
        args: ["C:\\data\\connection.json", "/inheritance:r", "/grant:r", expect.stringMatching(/:F$/)],
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = (() => {
      throw new Error("icacls: not found");
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    expect(restrictOnWindows("C:\\data\\connection.json", failing)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("readable by this user alone"));
  });
});
