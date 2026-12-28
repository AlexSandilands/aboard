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

describe("getting and connecting one", () => {
  it("has a page for every offered provider, and what connecting writes for each but T3 Code", () => {
    for (const id of OFFERED_PROVIDERS) {
      expect(PROVIDERS[id].page).toMatch(/^https:\/\//);
      expect(PROVIDERS[id].writes === null).toBe(PROVIDERS[id].mcpArgs === null);
    }
  });
});

describe("mcpWithCredential", () => {
  const setup = (id: keyof typeof PROVIDERS) =>
    PROVIDERS[id].mcpWithCredential?.("cortex", "https://board.example.com/mcp", "secret");

  // Word for word: each was run against a real server, and the CLIs are particular about the order.
  it("is what each agent app took", () => {
    expect(setup("claude-code")).toEqual({
      kind: "command",
      text: 'claude mcp add --scope user --transport http cortex https://board.example.com/mcp --header "Authorization: Bearer secret"',
      removeFirst: "claude mcp remove --scope user cortex",
    });
    expect(setup("codex")).toEqual({
      kind: "lines",
      file: "~/.codex/config.toml",
      text: '[mcp_servers.cortex]\nurl = "https://board.example.com/mcp"\nhttp_headers = { Authorization = "Bearer secret" }',
    });
    expect(setup("antigravity")).toEqual({
      kind: "command",
      text: 'agy mcp add --type http --header "Authorization: Bearer secret" cortex https://board.example.com/mcp',
    });
  });

  it("is there for every offered app but T3 Code, which runs the others", () => {
    const without = OFFERED_PROVIDERS.filter((id) => PROVIDERS[id].mcpWithCredential === null);
    expect(without).toEqual(["t3-code"]);
  });
});
