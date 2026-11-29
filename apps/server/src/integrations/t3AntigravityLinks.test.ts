import { BRAND, type ApiErrorBody } from "@repo/contracts";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import {
  findT3AntigravityBrokenLinks,
  repairT3AntigravityLink,
  t3AntigravityProfilesDir,
  t3LinkState,
} from "./t3AntigravityLinks.ts";

const PROFILE = "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32";
const OTHER = "0123456789abcdef";
/** What Cygwin writes in place of a link: the magic, then the target in UTF-16. */
const PLACEHOLDER = Buffer.concat([Buffer.from("IntxLNK\x01", "latin1"), Buffer.from("/home/u/.gemini", "utf16le")]);

let root: string;
let t3Home: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), `${BRAND.id}-t3-links-`));
  t3Home = join(root, "t3");
  userHome = join(root, "home");
  // Both targets exist, so T3 would link both.
  mkdirSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
  mkdirSync(join(userHome, ".gemini", "antigravity-cli", "skills"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A profile folder with its two link parents. */
const profile = (name = PROFILE) => {
  const dir = join(t3AntigravityProfilesDir(t3Home), name);
  mkdirSync(join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
  return dir;
};

describe("t3LinkState", () => {
  it("tells each kind of thing at a link path apart", () => {
    const dir = profile();
    expect(t3LinkState(join(dir, "config", "skills"))).toBe("missing");
    symlinkSync(join(userHome, ".gemini", "config", "skills"), join(dir, "config", "skills"));
    expect(t3LinkState(join(dir, "config", "skills"))).toBe("symlink");
    mkdirSync(join(dir, "antigravity-cli", "skills"));
    expect(t3LinkState(join(dir, "antigravity-cli", "skills"))).toBe("folder");
    writeFileSync(join(dir, "placeholder"), PLACEHOLDER);
    expect(t3LinkState(join(dir, "placeholder"))).toBe("placeholder");
    writeFileSync(join(dir, "plain"), "not a link");
    expect(t3LinkState(join(dir, "plain"))).toBe("file");
    writeFileSync(join(dir, "short"), "Intx");
    expect(t3LinkState(join(dir, "short"))).toBe("file");
  });

  it("calls a link to a placeholder a link, without reading through it", () => {
    const dir = profile();
    writeFileSync(join(root, "elsewhere"), PLACEHOLDER);
    symlinkSync(join(root, "elsewhere"), join(dir, "config", "skills"));
    expect(t3LinkState(join(dir, "config", "skills"))).toBe("symlink");
  });
});

describe("findT3AntigravityBrokenLinks", () => {
  it("finds nothing without T3 Code or its Antigravity profiles", () => {
    expect(findT3AntigravityBrokenLinks(join(root, "absent"), userHome)).toEqual([]);
    mkdirSync(t3AntigravityProfilesDir(t3Home), { recursive: true });
    expect(findT3AntigravityBrokenLinks(t3Home, userHome)).toEqual([]);
  });

  it("leaves missing paths, links and folders alone", () => {
    const dir = profile();
    symlinkSync(join(userHome, ".gemini", "config", "skills"), join(dir, "config", "skills"));
    mkdirSync(join(dir, "antigravity-cli", "skills"));
    expect(findT3AntigravityBrokenLinks(t3Home, userHome)).toEqual([]);
    expect(findT3AntigravityBrokenLinks(join(root, "t3-other"), userHome)).toEqual([]);
  });

  it("flags a placeholder and any other regular file at the folder links", () => {
    const dir = profile();
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    writeFileSync(join(dir, "antigravity-cli", "skills"), "stray");
    expect(findT3AntigravityBrokenLinks(t3Home, userHome)).toEqual([
      { profile: PROFILE, path: "config/skills", kind: "placeholder" },
      { profile: PROFILE, path: "antigravity-cli/skills", kind: "file" },
    ]);
  });

  it("doesn't flag a file whose target is missing: T3 skips that link", () => {
    const dir = profile();
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    rmSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
    expect(findT3AntigravityBrokenLinks(t3Home, userHome)).toEqual([]);
  });

  it("doesn't check the file links, where a regular file is the profile's own copy", () => {
    const dir = profile();
    writeFileSync(join(userHome, ".gemini", "GEMINI.md"), "rules");
    writeFileSync(join(dir, "GEMINI.md"), PLACEHOLDER);
    expect(findT3AntigravityBrokenLinks(t3Home, userHome)).toEqual([]);
  });

  it("checks every profile, and skips folders that aren't one", () => {
    writeFileSync(join(profile(), "config", "skills"), PLACEHOLDER);
    writeFileSync(join(profile(OTHER), "config", "skills"), PLACEHOLDER);
    writeFileSync(join(profile("not-a-profile"), "config", "skills"), PLACEHOLDER);
    expect(findT3AntigravityBrokenLinks(t3Home, userHome).map((b) => b.profile)).toEqual([OTHER, PROFILE]);
  });
});

describe("repairT3AntigravityLink", () => {
  it("deletes the stray file and leaves the rest of the profile", () => {
    const dir = profile();
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    writeFileSync(join(dir, "antigravity-cli", "skills"), PLACEHOLDER);
    writeFileSync(join(dir, "config", "config.json"), "{}");
    expect(repairT3AntigravityLink(t3Home, userHome, { profile: PROFILE, path: "config/skills" })).toEqual([
      { profile: PROFILE, path: "antigravity-cli/skills", kind: "placeholder" },
    ]);
    expect(existsSync(join(dir, "config", "skills"))).toBe(false);
    expect(existsSync(join(dir, "config", "config.json"))).toBe(true);
    // The board never makes the link: T3 does on its next launch.
    expect(t3LinkState(join(dir, "config", "skills"))).toBe("missing");
  });
});

describe("POST /api/providers/antigravity/t3-links/repair", () => {
  const repair = (json: unknown) =>
    createTestHarness({ t3Home, userHome }).request("/api/providers/antigravity/t3-links/repair", {
      method: "POST",
      json,
    });

  it("repairs a placeholder and answers with what is left", async () => {
    const dir = profile();
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    const res = await repair({ profile: PROFILE, path: "config/skills" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ t3Links: [] });
    expect(existsSync(join(dir, "config", "skills"))).toBe(false);
  });

  it("refuses a folder, a link, a missing path or a file whose target is gone, and keeps them", async () => {
    const dir = profile();
    mkdirSync(join(dir, "config", "skills"));
    symlinkSync(join(userHome, ".gemini", "antigravity-cli", "skills"), join(dir, "antigravity-cli", "skills"));
    for (const path of ["config/skills", "antigravity-cli/skills"]) {
      const res = await repair({ profile: PROFILE, path });
      expect(res.status).toBe(400);
      expect(((await res.json()) as ApiErrorBody).error.message).toMatch(/left alone/);
    }
    expect(lstatSync(join(dir, "config", "skills")).isDirectory()).toBe(true);
    expect(lstatSync(join(dir, "antigravity-cli", "skills")).isSymbolicLink()).toBe(true);

    rmSync(join(dir, "config", "skills"), { recursive: true });
    expect((await repair({ profile: PROFILE, path: "config/skills" })).status).toBe(400);

    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    rmSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
    expect((await repair({ profile: PROFILE, path: "config/skills" })).status).toBe(400);
    expect(existsSync(join(dir, "config", "skills"))).toBe(true);
  });

  it("refuses paths outside the list and profiles that aren't one", async () => {
    const dir = profile();
    writeFileSync(join(dir, "GEMINI.md"), PLACEHOLDER);
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    for (const body of [
      { profile: PROFILE, path: "GEMINI.md" },
      { profile: PROFILE, path: "config/config.json" },
      { profile: PROFILE, path: "../../config/skills" },
      { profile: `../${PROFILE}`, path: "config/skills" },
      { profile: "..", path: "config/skills" },
      { path: "config/skills" },
    ]) {
      expect((await repair(body)).status).toBe(400);
    }
    expect((await repair({ profile: OTHER, path: "config/skills" })).status).toBe(404);
    expect(existsSync(join(dir, "GEMINI.md"))).toBe(true);
    expect(existsSync(join(dir, "config", "skills"))).toBe(true);
  });
});
