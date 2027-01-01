import { BRAND, type RepairT3AntigravityLinkInput } from "@repo/contracts";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import {
  repairT3AntigravityLink,
  repairT3AntigravityLinks,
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
