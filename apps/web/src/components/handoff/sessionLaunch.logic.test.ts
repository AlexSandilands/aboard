import { describe, expect, it } from "vitest";
import { rememberedPermissions } from "./sessionLaunch.logic";

describe("session permissions", () => {
  it("opens each CLI on its last pick, else its own settings", () => {
    const byHarness = { "claude-code": "bypass", codex: "default", antigravity: "auto" };
    expect(rememberedPermissions(byHarness, "claude-code")).toBe("bypass");
    expect(rememberedPermissions(byHarness, "codex")).toBe("default");
    expect(rememberedPermissions(byHarness, "copilot-cli")).toBe("default");
    // A mode this version doesn't know.
    expect(rememberedPermissions(byHarness, "antigravity")).toBe("default");
  });
});
