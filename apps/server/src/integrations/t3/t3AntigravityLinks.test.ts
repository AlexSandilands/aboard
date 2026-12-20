import { BRAND, type RepairT3AntigravityLinkInput } from "@repo/contracts";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import {
  findT3AntigravityBrokenLinks,
  repairT3AntigravityLink,
  repairT3AntigravityLinks,
  t3AntigravityProfilesDir,
  t3LinksReadinessItem,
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

describe("repairT3AntigravityLinks, the board's Repair", () => {
  it("deletes every stray file in every profile, and leaves a folder or link alone", () => {
    writeFileSync(join(profile(), "config", "skills"), PLACEHOLDER);
    writeFileSync(join(profile(), "antigravity-cli", "skills"), "not a link");
    const other = profile(OTHER);
    writeFileSync(join(other, "config", "skills"), PLACEHOLDER);
    mkdirSync(join(other, "antigravity-cli", "skills"));
    const { repaired, left } = repairT3AntigravityLinks(t3Home, userHome);
    expect(repaired.map((b) => `${b.profile.slice(0, 4)} ${b.path}`)).toEqual([
      "0123 config/skills",
      "ac0a config/skills",
      "ac0a antigravity-cli/skills",
    ]);
    expect(left).toEqual([]);
    expect(lstatSync(join(other, "antigravity-cli", "skills")).isDirectory()).toBe(true);
  });
});

describe("t3LinksReadinessItem", () => {
  it("is null without an Antigravity profile, failing with a stray file, ok once it is gone", () => {
    expect(t3LinksReadinessItem(t3Home, userHome)).toBeNull();
    const dir = profile();
    expect(t3LinksReadinessItem(t3Home, userHome)).toEqual({
      id: "t3:antigravity-links",
      group: "t3",
      state: "ok",
      detail: null,
      fix: null,
    });
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    expect(t3LinksReadinessItem(t3Home, userHome)).toMatchObject({
      state: "failing",
      detail: expect.stringMatching(/^T3 Code's Antigravity skill links are broken: .* ~\/\.gemini\/config\/skills,/),
    });
  });
});

// The board's Repair (t3LinksRepairOperation) calls this for each broken link it finds; what it refuses is the
// function's.
describe("repairT3AntigravityLink refuses", () => {
  const codeOf = (input: Partial<RepairT3AntigravityLinkInput>) => {
    try {
      repairT3AntigravityLink(t3Home, userHome, input as RepairT3AntigravityLinkInput);
    } catch (error) {
      return error instanceof AppError ? { code: error.code, message: error.message } : { code: String(error) };
    }
    return { code: "none" };
  };

  it("a folder, a link, a missing path or a file whose target is gone, and keeps them", () => {
    const dir = profile();
    mkdirSync(join(dir, "config", "skills"));
    symlinkSync(join(userHome, ".gemini", "antigravity-cli", "skills"), join(dir, "antigravity-cli", "skills"));
    for (const path of ["config/skills", "antigravity-cli/skills"] as const) {
      expect(codeOf({ profile: PROFILE, path })).toEqual({
        code: "VALIDATION",
        message: expect.stringMatching(/left alone/),
      });
    }
    expect(lstatSync(join(dir, "config", "skills")).isDirectory()).toBe(true);
    expect(lstatSync(join(dir, "antigravity-cli", "skills")).isSymbolicLink()).toBe(true);

    rmSync(join(dir, "config", "skills"), { recursive: true });
    expect(codeOf({ profile: PROFILE, path: "config/skills" }).code).toBe("VALIDATION");

    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    rmSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
    expect(codeOf({ profile: PROFILE, path: "config/skills" }).code).toBe("VALIDATION");
    expect(existsSync(join(dir, "config", "skills"))).toBe(true);
  });

  it("paths outside the list and profiles that aren't one", () => {
    const dir = profile();
    writeFileSync(join(dir, "GEMINI.md"), PLACEHOLDER);
    writeFileSync(join(dir, "config", "skills"), PLACEHOLDER);
    for (const input of [
      { profile: PROFILE, path: "GEMINI.md" },
      { profile: PROFILE, path: "config/config.json" },
      { profile: PROFILE, path: "../../config/skills" },
      { profile: `../${PROFILE}`, path: "config/skills" },
      { profile: "..", path: "config/skills" },
      { path: "config/skills" },
    ]) {
      expect(codeOf(input as Partial<RepairT3AntigravityLinkInput>).code).toBe("VALIDATION");
    }
    expect(codeOf({ profile: OTHER, path: "config/skills" }).code).toBe("NOT_FOUND");
    expect(existsSync(join(dir, "GEMINI.md"))).toBe(true);
    expect(existsSync(join(dir, "config", "skills"))).toBe(true);
  });
});
