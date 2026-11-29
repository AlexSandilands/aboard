import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stackFingerprint } from "./stackFingerprint.ts";

// What a checklist was made from (docs/features/remote-machines.md#a-projects-checklist): what changes the tools a
// project needs changes it; a dependency bump doesn't.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "stack-"));
  dirs.push(dir);
  return dir;
};

describe("a stack's fingerprint", () => {
  it("changes with a lockfile's kind, a version file, a CI workflow or package.json's toolchain", () => {
    const dir = folder();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a", packageManager: "pnpm@11.2.0" }));
    const before = stackFingerprint(dir);
    expect(before).toMatch(/^[0-9a-f]{16}$/);

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "b", packageManager: "pnpm@11.2.0", version: "2" }),
    );
    expect(stackFingerprint(dir)).toBe(before);

    const steps: Array<[string, string]> = [
      ["pnpm-lock.yaml", "lockfileVersion: 9\n"],
      [".nvmrc", "24\n"],
      [".github/workflows/ci.yml", "on: push\n"],
    ];
    let last = before;
    for (const [file, text] of steps) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), text);
      const now = stackFingerprint(dir);
      expect({ file, changed: now !== last }).toEqual({ file, changed: true });
      last = now;
    }
    // A lockfile counts by its name only: its contents change with every dependency.
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\npackages: {}\n");
    expect(stackFingerprint(dir)).toBe(last);
  });

  it("reads go.mod's Go version, not its requirements", () => {
    const dir = folder();
    writeFileSync(join(dir, "go.mod"), "module x\n\ngo 1.22\n\nrequire a v1.0.0\n");
    const before = stackFingerprint(dir);
    writeFileSync(join(dir, "go.mod"), "module x\n\ngo 1.22\n\nrequire a v1.1.0\n");
    expect(stackFingerprint(dir)).toBe(before);
    writeFileSync(join(dir, "go.mod"), "module x\n\ngo 1.24\n\nrequire a v1.1.0\n");
    expect(stackFingerprint(dir)).not.toBe(before);
  });

  it("is null for a folder that isn't there", () => {
    expect(stackFingerprint(join(tmpdir(), "no-such-stack-folder"))).toBeNull();
  });
});
