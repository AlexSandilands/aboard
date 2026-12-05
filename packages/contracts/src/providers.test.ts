import { describe, expect, it } from "vitest";
import {
  OFFERED_HARNESSES,
  OFFERED_PROVIDERS,
  offeredHarnessesOf,
  offeredProvidersOf,
  PROVIDERS,
  providerActive,
} from "./providers.ts";

describe("offered providers", () => {
  it("hides the Copilot CLI from every list, and reads it as off", () => {
    expect(OFFERED_PROVIDERS).toEqual(["t3-code", "claude-code", "codex", "antigravity"]);
    expect(OFFERED_HARNESSES).toEqual(["claude-code", "codex", "antigravity"]);
    expect(providerActive({ providers: [{ id: "copilot-cli", enabled: true }] }, "copilot-cli")).toBe(false);
    expect(providerActive({ providers: [{ id: "codex", enabled: true }] }, "codex")).toBe(true);
  });

  it("brings it back with its one flag", () => {
    const flipped = { ...PROVIDERS, "copilot-cli": { ...PROVIDERS["copilot-cli"], offered: true } };
    expect(offeredProvidersOf(flipped)).toEqual(["t3-code", "claude-code", "codex", "copilot-cli", "antigravity"]);
    expect(offeredHarnessesOf(flipped)).toEqual(["claude-code", "codex", "copilot-cli", "antigravity"]);
  });
});
