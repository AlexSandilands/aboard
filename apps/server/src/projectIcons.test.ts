import { BRAND, type IconCandidate } from "@repo/contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findIconCandidates, resolveIconFile } from "./projectIcons.ts";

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

const paths = (found: IconCandidate[]) => found.map((candidate) => candidate.path);
const noGit = async () => ({ code: 128, stdout: "", stderr: "not a git repository" });

describe("findIconCandidates", () => {
  it("keeps images under 2 MB and ranks icon-like names, then shallower paths", async () => {
    const root = tempDir();
    put(root, "readme.md");
    put(root, "photo.png");
    put(root, "docs/shot.jpg");
    put(root, "assets/logo.svg");
    put(root, "favicon.ico");
    put(root, "deep/er/icon.webp");
    put(root, "big.png", 2 * 1024 * 1024 + 1);
    put(root, "empty.png", 0);
    put(root, "notes.txt");
    const found = await findIconCandidates(root, noGit);
    expect(paths(found)).toEqual(["favicon.ico", "assets/logo.svg", "deep/er/icon.webp", "photo.png", "docs/shot.jpg"]);
    expect(found[0]).toEqual({ path: "favicon.ico", name: "favicon.ico", bytes: 10 });
  });

  it("walks a folder that isn't a repo, skipping build folders, stopping at 4 levels, never following links", async () => {
    const root = tempDir();
    for (const dir of ["node_modules", ".git", "dist", "build", ".next", "coverage"]) put(root, `${dir}/a.png`);
    put(root, "a/b/c/d/e.png");
    put(root, "a/b/c/d/f/too-deep.png");
    put(root, "src/ok.png");
    const outside = tempDir();
    put(outside, "secret.png");
    symlinkSync(join(outside, "secret.png"), join(root, "link.png"));
    symlinkSync(outside, join(root, "linked-dir"), "dir");
    expect(paths(await findIconCandidates(root, noGit))).toEqual(["src/ok.png", "a/b/c/d/e.png"]);
  });

  it("caps the list at 60", async () => {
    const root = tempDir();
    for (let i = 0; i < 70; i++) put(root, `img${String(i).padStart(2, "0")}.png`);
    expect(await findIconCandidates(root, noGit)).toHaveLength(60);
  });

  it("lists a git folder with git, so ignored files are left out", async () => {
    const root = tempDir();
    execFileSync("git", ["init", "-q"], { cwd: root });
    put(root, ".gitignore");
    writeFileSync(join(root, ".gitignore"), "ignored/\n");
    put(root, "ignored/logo.png");
    // Deeper than the walk goes: only git would find it.
    put(root, "a/b/c/d/e/f/kept.png");
    put(root, "vendor/pkg/kept-too.png");
    expect(paths(await findIconCandidates(root))).toEqual(["vendor/pkg/kept-too.png", "a/b/c/d/e/f/kept.png"]);
  });
});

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
