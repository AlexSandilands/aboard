import { describe, expect, it } from "vitest";
import { readLegacyModelChoice } from "./modelProfiles.ts";

describe("model profiles", () => {
  it("reads every shape the board ever saved, for migrations and old bundles", () => {
    expect(readLegacyModelChoice({ from: "task" })).toBe("inherit");
    expect(readLegacyModelChoice(null)).toBe("inherit");
    expect(readLegacyModelChoice(undefined)).toBe("inherit");
    expect(readLegacyModelChoice("")).toBe("inherit");
    expect(readLegacyModelChoice({ tier: "deep" })).toEqual({ tier: "deep" });
    expect(readLegacyModelChoice("haiku")).toEqual({ provider: "claude-code", model: "haiku" });
    expect(readLegacyModelChoice({ model: "haiku" })).toEqual({ provider: "claude-code", model: "haiku" });
    expect(readLegacyModelChoice("gpt-5.5", "codex")).toEqual({ provider: "codex", model: "gpt-5.5" });
    expect(readLegacyModelChoice({ profile: "codex61" })).toEqual({ profile: "codex61" });
    expect(readLegacyModelChoice("not a model")).toBeNull();
    expect(readLegacyModelChoice(42)).toBeNull();
  });
});
