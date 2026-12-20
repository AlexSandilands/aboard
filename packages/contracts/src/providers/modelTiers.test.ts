import { describe, expect, it } from "vitest";
import { CLI_EFFORTS, CliEffort, cliEffortFor, ModelTierSetting, modelNamesItsEffort } from "./modelTiers.ts";
import { ModelProfile } from "./modelProfiles.ts";

describe("cli effort", () => {
  it("parses settings saved before it existed, and ones that carry it", () => {
    const old = { description: null, t3: null, cli: { "claude-code": "opus" } };
    expect(ModelTierSetting.parse(old)).toEqual(old);
    const withEffort = { ...old, cliEffort: { "claude-code": "high" } };
    expect(ModelTierSetting.parse(withEffort).cliEffort).toEqual({ "claude-code": "high" });
  });

  it("refuses a level no CLI takes, on a tier and on a custom model", () => {
    const base = { description: null, t3: null };
    expect(ModelTierSetting.safeParse({ ...base, cliEffort: { "claude-code": "huge" } }).success).toBe(false);
    const profile = { id: "x", name: "X", ...base };
    expect(ModelProfile.safeParse({ ...profile, cliEffort: { "copilot-cli": "huge" } }).success).toBe(false);
    expect(ModelProfile.parse({ ...profile, cliEffort: { "copilot-cli": "none" } }).cliEffort).toEqual({
      "copilot-cli": "none",
    });
  });

  it("takes a level only for a CLI that accepts it", () => {
    expect(cliEffortFor("claude-code", "high")).toBe("high");
    expect(cliEffortFor("claude-code", "none")).toBeNull();
    expect(cliEffortFor("claude-code", "minimal")).toBeNull();
    expect(cliEffortFor("copilot-cli", "none")).toBe("none");
    expect(cliEffortFor("copilot-cli", null)).toBeNull();
    expect(cliEffortFor("codex", "minimal")).toBe("minimal");
    expect(cliEffortFor("codex", "none")).toBe("none");
  });

  it("knows an Antigravity model id that names its own level", () => {
    expect(modelNamesItsEffort("antigravity", "gemini-4-neon-high")).toBe(true);
    expect(modelNamesItsEffort("antigravity", "gemini-3.8-flash-low")).toBe(true);
    expect(modelNamesItsEffort("antigravity", "gemini-pro-orchestrator")).toBe(false);
    expect(modelNamesItsEffort("antigravity", null)).toBe(false);
    // Only agy's ids carry the level this way.
    expect(modelNamesItsEffort("codex", "gpt-5.5-high")).toBe(false);
  });

  it("lists only valid levels for each harness", () => {
    for (const levels of Object.values(CLI_EFFORTS)) {
      for (const level of levels) expect(CliEffort.safeParse(level).success).toBe(true);
    }
    expect(CLI_EFFORTS["claude-code"]).not.toContain("none");
  });
});
