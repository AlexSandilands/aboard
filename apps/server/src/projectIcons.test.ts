import { BRAND } from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveIconFile } from "./projectIcons.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-icons-`));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function put(root: string, path: string, size = 10): void {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, "x".repeat(size));
}

describe("resolveIconFile", () => {
  it("refuses a file whose real path leads out of the folder", async () => {
    const root = tempDir();
    const outside = tempDir();
    put(outside, "secret.png");
    put(root, "ok.png");
    // The scan doesn't walk into a linked folder, so this stops at the candidate list; the real-path check behind it is a second line.
    symlinkSync(outside, join(root, "linked"), "dir");
    expect(await resolveIconFile(root, "linked/secret.png")).toBeNull();
    expect(await resolveIconFile(root, "ok.png")).toMatchObject({ contentType: "image/png" });
  });

  it("serves only a path the scan lists, never ../ or an absolute one", async () => {
    const root = tempDir();
    put(root, "photo.png");
    put(root, "notes.txt");
    const outside = tempDir();
    put(outside, "secret.png");
    for (const path of [
      "notes.txt",
      "../secret.png",
      `../${basename(outside)}/secret.png`,
      join(outside, "secret.png"),
    ]) {
      expect({ path, file: await resolveIconFile(root, path) }).toEqual({ path, file: null });
    }
  });
});
