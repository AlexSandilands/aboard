import { describe, expect, it } from "vitest";
import { BundleSkill } from "./sail/automationBundle.ts";
import { SkillFiles, SkillName } from "./skillSync.ts";

// A skill is written on every machine the board has, Windows ones too, where some names can't be a file or folder.
describe("skill names on every machine", () => {
  it("refuses a name Windows keeps for a device, whatever its case, for a skill or a bundle's skill", () => {
    for (const name of ["con", "NUL", "Aux", "prn", "com1", "LPT9"]) {
      expect(SkillName.safeParse(name).success).toBe(false);
      expect(BundleSkill.safeParse({ name, body: "x" }).success).toBe(false);
    }
    for (const name of ["console", "nullable", "com0", "com10", "auxiliary", "review"]) {
      expect(SkillName.safeParse(name).success).toBe(true);
      expect(BundleSkill.safeParse({ name, body: "x" }).success).toBe(true);
    }
  });

  it("refuses a file beside it with such a name in any folder, with or without an extension", () => {
    for (const path of ["con.md", "notes/nul", "AUX/readme.md", "docs/com3.tar.gz"]) {
      expect(SkillFiles.safeParse({ [path]: "x" }).success).toBe(false);
    }
    expect(SkillFiles.safeParse({ "reference/console.md": "x", "connect.md": "x" }).success).toBe(true);
  });
});
