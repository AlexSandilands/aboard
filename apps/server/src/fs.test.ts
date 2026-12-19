import { BRAND } from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { browseDirectory } from "./fs.ts";

const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-fs-`));
for (const name of ["beta", "Alpha", ".hidden", "gamma"]) mkdirSync(join(root, name));
writeFileSync(join(root, "file.txt"), "x");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("fs browse", () => {
  it("lists visible directories sorted case-insensitively", () => {
    const result = browseDirectory(root);
    expect(result.entries.map((e) => e.name)).toEqual(["Alpha", "beta", "gamma"]);
    expect(result.entries[0]!.fullPath).toBe(join(root, "Alpha"));
    expect(result.parentPath).toBe(dirname(root));
  });

  it("expands ~ and defaults to the home directory", () => {
    expect(browseDirectory("").path).toBe(homedir());
    expect(browseDirectory("~").path).toBe(homedir());
  });

  // The first listing probes every drive letter, and an unmapped or network drive can take seconds to answer. The
  // next test reads the cached result.
  it("lists drive roots for / on Windows", { timeout: 60_000 }, () => {
    const drives = browseDirectory("/", "win32");
    expect(drives.parentPath).toBeNull();
  });

  it.runIf(process.platform === "win32")("finds at least one drive on a Windows host", () => {
    expect(browseDirectory("/", "win32").entries.length).toBeGreaterThan(0);
  });

  it("starts an empty path, ~ and a relative path from the home folder it is given", () => {
    expect(browseDirectory("", "linux", root).path).toBe(root);
    expect(browseDirectory("~/beta", "linux", root).path).toBe(join(root, "beta"));
    expect(browseDirectory("gamma", "linux", root).path).toBe(join(root, "gamma"));
  });

  it("refuses a missing folder and a file with what the picker shows", () => {
    expect(() => browseDirectory(join(root, "nope"))).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => browseDirectory(join(root, "file.txt"))).toThrow(expect.objectContaining({ code: "VALIDATION" }));
  });
});
